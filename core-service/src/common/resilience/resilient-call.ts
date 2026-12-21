import { CircuitBreaker } from "./circuit-breaker";

/**
 * Lời gọi HTTP liên service có timeout, thử lại và circuit breaker.
 *
 * Phân loại lỗi:
 * - Lỗi nghiệp vụ (service phía sau trả 4xx): ném nguyên lỗi gốc cho người gọi
 *   tự đổi thành mã 4xx có ý nghĩa. Không thử lại, không tính vào circuit.
 * - Lỗi hạ tầng: `UpstreamFailure` với `kind` là `timeout` (người gọi trả 504)
 *   hoặc `unavailable` (503): mất kết nối, DNS, 502/503/504, circuit đang mở.
 */
export type UpstreamFailureKind = "timeout" | "unavailable";

export class UpstreamFailure extends Error {
    constructor(
        readonly upstream: string,
        readonly kind: UpstreamFailureKind,
        readonly reason: string,
        readonly attempts: number,
    ) {
        super(`${upstream}: ${reason} (sau ${attempts} lần gọi)`);
    }
}

export interface RetryPolicy {
    /** false: gọi một lần, không thử lại, không circuit (cách làm cũ, dùng để so sánh). */
    enabled: boolean;
    /** Số lần thử lại thêm sau lần đầu. */
    retries: number;
    /** Chờ trước lần thử lại thứ n: baseDelayMs × 2^(n-1). */
    baseDelayMs: number;
}

export interface CallOptions {
    /**
     * Lời gọi an toàn để gửi lại kể cả khi có thể đã tới nơi (đọc dữ liệu,
     * hoặc service phía sau tự chống trùng). False: chỉ thử lại khi chắc chắn
     * request chưa tới nơi (từ chối kết nối, DNS).
     */
    idempotent: boolean;
}

/** Request chắc chắn chưa tới service phía sau: gửi lại không tạo bản trùng. */
const NOT_DELIVERED = new Set([
    "ECONNREFUSED",
    "ENOTFOUND",
    "EAI_AGAIN",
    "EHOSTUNREACH",
    "ENETUNREACH",
]);
const TIMEOUT_CODES = new Set(["ECONNABORTED", "ETIMEDOUT", "ESOCKETTIMEDOUT"]);
const RETRYABLE_STATUS = new Set([502, 503, 504]);

interface Classified {
    business: boolean;
    kind: UpstreamFailureKind;
    delivered: boolean;
    reason: string;
}

/** Đọc lỗi kiểu axios (err.response.status, err.code). */
export function classify(err: unknown): Classified {
    const e = err as {
        response?: { status?: number };
        code?: string;
        message?: string;
    };
    const status = e?.response?.status;
    if (status !== undefined) {
        if (status < 500)
            return {
                business: true,
                kind: "unavailable",
                delivered: true,
                reason: `HTTP ${status}`,
            };
        return {
            business: false,
            kind: status === 504 ? "timeout" : "unavailable",
            delivered: !RETRYABLE_STATUS.has(status) || status === 504,
            reason: `HTTP ${status}`,
        };
    }
    const code = e?.code ?? "";
    if (TIMEOUT_CODES.has(code) || /timeout/i.test(e?.message ?? "")) {
        return {
            business: false,
            kind: "timeout",
            delivered: true,
            reason: code || "timeout",
        };
    }
    return {
        business: false,
        kind: "unavailable",
        delivered: !NOT_DELIVERED.has(code),
        reason: code || e?.message || "lỗi mạng",
    };
}

const defaultSleep = (ms: number) =>
    new Promise<void>((r) => setTimeout(r, ms));

export async function resilientCall<T>(
    breaker: CircuitBreaker,
    policy: RetryPolicy,
    options: CallOptions,
    fn: () => Promise<T>,
    sleep: (ms: number) => Promise<void> = defaultSleep,
): Promise<T> {
    const maxAttempts = policy.enabled ? 1 + Math.max(0, policy.retries) : 1;
    let last: Classified | undefined;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (policy.enabled && !breaker.tryAcquire()) {
            const { retryInMs } = breaker.snapshot();
            throw new UpstreamFailure(
                breaker.name,
                "unavailable",
                `circuit mở, thử lại sau ${retryInMs ?? 0} ms`,
                attempt - 1,
            );
        }
        try {
            const result = await fn();
            if (policy.enabled) breaker.onSuccess();
            return result;
        } catch (err) {
            const c = classify(err);
            if (c.business) {
                // Service phía sau vẫn trả lời được: mạch coi như khoẻ.
                if (policy.enabled) breaker.onSuccess();
                throw err;
            }
            if (policy.enabled) breaker.onFailure();
            last = c;
            const canRetry = options.idempotent || !c.delivered;
            if (!canRetry || attempt === maxAttempts) {
                throw new UpstreamFailure(
                    breaker.name,
                    c.kind,
                    c.reason,
                    attempt,
                );
            }
            await sleep(policy.baseDelayMs * 2 ** (attempt - 1));
        }
    }
    // Không tới được đây; giữ cho TypeScript.
    throw new UpstreamFailure(
        breaker.name,
        last?.kind ?? "unavailable",
        last?.reason ?? "không rõ",
        maxAttempts,
    );
}
