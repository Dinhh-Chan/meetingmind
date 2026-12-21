import { CircuitBreaker, CircuitState } from "./circuit-breaker";
import {
    classify,
    resilientCall,
    RetryPolicy,
    UpstreamFailure,
} from "./resilient-call";

const policy: RetryPolicy = { enabled: true, retries: 2, baseDelayMs: 10 };
const noSleep = jest.fn(async () => undefined);
const refused = () =>
    Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
const timeout = () =>
    Object.assign(new Error("timeout of 8000ms exceeded"), {
        code: "ECONNABORTED",
    });
const http = (status: number) =>
    Object.assign(new Error(`HTTP ${status}`), { response: { status } });

describe("classify", () => {
    it("4xx là lỗi nghiệp vụ", () => {
        expect(classify(http(404)).business).toBe(true);
        expect(classify(http(422)).business).toBe(true);
    });
    it("timeout là kind timeout, có thể đã tới nơi", () => {
        expect(classify(timeout())).toMatchObject({
            business: false,
            kind: "timeout",
            delivered: true,
        });
    });
    it("từ chối kết nối là chưa tới nơi", () => {
        expect(classify(refused())).toMatchObject({
            business: false,
            kind: "unavailable",
            delivered: false,
        });
    });
    it("503 chưa xử lý, 504 là timeout", () => {
        expect(classify(http(503))).toMatchObject({
            kind: "unavailable",
            delivered: false,
        });
        expect(classify(http(504))).toMatchObject({ kind: "timeout" });
    });
});

describe("resilientCall", () => {
    beforeEach(() => noSleep.mockClear());

    it("thử lại khi mất kết nối rồi thành công", async () => {
        const breaker = new CircuitBreaker("ai", 5, 1000);
        const fn = jest
            .fn()
            .mockRejectedValueOnce(refused())
            .mockResolvedValueOnce("ok");
        await expect(
            resilientCall(breaker, policy, { idempotent: false }, fn, noSleep),
        ).resolves.toBe("ok");
        expect(fn).toHaveBeenCalledTimes(2);
        expect(noSleep).toHaveBeenCalledWith(10);
        expect(breaker.snapshot().state).toBe(CircuitState.CLOSED);
    });

    it("lỗi nghiệp vụ 4xx ném nguyên, không thử lại", async () => {
        const breaker = new CircuitBreaker("ai", 5, 1000);
        const err = http(404);
        const fn = jest.fn().mockRejectedValue(err);
        await expect(
            resilientCall(breaker, policy, { idempotent: true }, fn, noSleep),
        ).rejects.toBe(err);
        expect(fn).toHaveBeenCalledTimes(1);
        expect(breaker.snapshot().consecutiveFailures).toBe(0);
    });

    it("timeout với lời gọi ghi dữ liệu: không thử lại, trả kind timeout", async () => {
        const breaker = new CircuitBreaker("ai", 5, 1000);
        const fn = jest.fn().mockRejectedValue(timeout());
        const err = (await resilientCall(
            breaker,
            policy,
            { idempotent: false },
            fn,
            noSleep,
        ).catch((e: unknown) => e)) as UpstreamFailure;
        expect(err).toBeInstanceOf(UpstreamFailure);
        expect(err.kind).toBe("timeout");
        expect(fn).toHaveBeenCalledTimes(1);
    });

    it("timeout với lời gọi đọc: thử lại đủ số lần, lùi thời gian theo cấp số nhân", async () => {
        const breaker = new CircuitBreaker("ai", 10, 1000);
        const fn = jest.fn().mockRejectedValue(timeout());
        await expect(
            resilientCall(breaker, policy, { idempotent: true }, fn, noSleep),
        ).rejects.toMatchObject({
            kind: "timeout",
            attempts: 3,
        });
        expect(noSleep.mock.calls).toEqual([[10], [20]]);
    });

    it("tắt (enabled=false): gọi đúng một lần, không đụng circuit", async () => {
        const breaker = new CircuitBreaker("ai", 1, 1000);
        const fn = jest.fn().mockRejectedValue(refused());
        await expect(
            resilientCall(
                breaker,
                { ...policy, enabled: false },
                { idempotent: true },
                fn,
                noSleep,
            ),
        ).rejects.toBeInstanceOf(UpstreamFailure);
        expect(fn).toHaveBeenCalledTimes(1);
        expect(breaker.snapshot().state).toBe(CircuitState.CLOSED);
    });

    it("circuit mở thì từ chối ngay, không gọi service", async () => {
        const breaker = new CircuitBreaker("ai", 2, 1000);
        const fn = jest.fn().mockRejectedValue(refused());
        await resilientCall(
            breaker,
            { ...policy, retries: 1 },
            { idempotent: true },
            fn,
            noSleep,
        ).catch(() => 0);
        expect(breaker.snapshot().state).toBe(CircuitState.OPEN);
        fn.mockClear();
        const err = (await resilientCall(
            breaker,
            policy,
            { idempotent: true },
            fn,
            noSleep,
        ).catch((e: unknown) => e)) as UpstreamFailure;
        expect(err).toMatchObject({ kind: "unavailable" });
        expect(err.reason).toMatch(/circuit mở/);
        expect(fn).not.toHaveBeenCalled();
    });
});

describe("CircuitBreaker", () => {
    it("CLOSED → OPEN khi đủ ngưỡng, HALF_OPEN sau openMs, đóng lại khi lời gọi thử thành công", () => {
        let now = 0;
        const b = new CircuitBreaker("ai", 3, 1000, () => now);
        for (let i = 0; i < 3; i++) {
            expect(b.tryAcquire()).toBe(true);
            b.onFailure();
        }
        expect(b.snapshot()).toMatchObject({
            state: CircuitState.OPEN,
            retryInMs: 1000,
        });
        now = 500;
        expect(b.tryAcquire()).toBe(false);
        now = 1000;
        expect(b.tryAcquire()).toBe(true);
        expect(b.snapshot().state).toBe(CircuitState.HALF_OPEN);
        // Chỉ một lời gọi thử mỗi lần.
        expect(b.tryAcquire()).toBe(false);
        b.onSuccess();
        expect(b.snapshot()).toMatchObject({
            state: CircuitState.CLOSED,
            consecutiveFailures: 0,
        });
    });

    it("lời gọi thử thất bại thì mở lại ngay", () => {
        let now = 0;
        const b = new CircuitBreaker("ai", 1, 1000, () => now);
        b.tryAcquire();
        b.onFailure();
        now = 1000;
        expect(b.tryAcquire()).toBe(true);
        b.onFailure();
        expect(b.snapshot().state).toBe(CircuitState.OPEN);
        now = 1500;
        expect(b.tryAcquire()).toBe(false);
    });

    it("thành công xen giữa thì đếm lại từ đầu", () => {
        const b = new CircuitBreaker("ai", 3, 1000);
        b.onFailure();
        b.onFailure();
        b.onSuccess();
        b.onFailure();
        expect(b.snapshot()).toMatchObject({
            state: CircuitState.CLOSED,
            consecutiveFailures: 1,
        });
    });
});
