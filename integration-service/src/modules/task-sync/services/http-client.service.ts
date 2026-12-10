import { Injectable } from "@nestjs/common";
import { ProviderError } from "../common/provider-error";

export const DEFAULT_HTTP_TIMEOUT_MS = 10_000;

export interface HttpRequestOptions {
    method?: "GET" | "POST" | "PUT" | "DELETE";
    query?: Record<string, string | number | boolean | undefined>;
    /** Gửi dạng JSON. */
    body?: unknown;
    timeoutMs?: number;
}

export interface HttpResponse<T = any> {
    status: number;
    ok: boolean;
    /** JSON nếu đọc được, không thì chuỗi thô (Trello trả lỗi dạng text). */
    data: T;
}

/**
 * Lỗi mạng tạm thời (DNS chập chờn, kết nối bị ngắt) đáng thử lại: yêu cầu chưa
 * tới được nhà cung cấp nên gửi lại không tạo bản trùng.
 */
const RETRYABLE_CODES = new Set([
    "EAI_AGAIN",
    "ECONNRESET",
    "ECONNREFUSED",
    "ETIMEDOUT",
    "ENETUNREACH",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_SOCKET",
]);

/** Chờ trước lần thử thứ 2, thứ 3. */
export const RETRY_DELAYS_MS = [500, 1500];

/**
 * Bọc `fetch` có sẵn của Node, thêm timeout và thử lại khi lỗi mạng tạm thời.
 * Tách thành injectable để test thay được, không gọi mạng thật.
 */
@Injectable()
export class HttpClient {
    protected sleep(ms: number): Promise<void> {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    async request<T = any>(
        url: string,
        options: HttpRequestOptions = {},
    ): Promise<HttpResponse<T>> {
        const target = new URL(url);
        for (const [key, value] of Object.entries(options.query ?? {})) {
            if (value !== undefined) {
                target.searchParams.set(key, String(value));
            }
        }
        const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
        const hasBody = options.body !== undefined;
        const method = options.method ?? "GET";
        for (let attempt = 0; ; attempt++) {
            try {
                const res = await fetch(target, {
                    method,
                    headers: hasBody
                        ? { "Content-Type": "application/json" }
                        : undefined,
                    body: hasBody ? JSON.stringify(options.body) : undefined,
                    signal: AbortSignal.timeout(timeoutMs),
                });
                const text = await res.text();
                let data: any = text;
                try {
                    data = text ? JSON.parse(text) : null;
                } catch {
                    // Không phải JSON: giữ nguyên chuỗi.
                }
                return { status: res.status, ok: res.ok, data };
            } catch (err) {
                const timedOut = err?.name === "TimeoutError";
                const code = err?.cause?.code;
                // Quá giờ chờ phản hồi thì yêu cầu ghi có thể đã tới nơi: chỉ
                // thử lại với GET, tránh gửi trùng tin Telegram / thẻ Trello.
                const retryable =
                    (code && RETRYABLE_CODES.has(code)) ||
                    (timedOut && method === "GET");
                if (retryable && attempt < RETRY_DELAYS_MS.length) {
                    await this.sleep(RETRY_DELAYS_MS[attempt]);
                    continue;
                }
                // Lỗi mạng/timeout là lỗi phía nhà cung cấp. Chỉ nêu host: đường
                // dẫn (Telegram) và query (Trello) chứa token.
                const reason = timedOut
                    ? `quá ${timeoutMs}ms không phản hồi`
                    : code || err?.name || "lỗi mạng";
                throw new ProviderError(
                    `Không gọi được ${target.host}: ${reason}`,
                );
            }
        }
    }
}
