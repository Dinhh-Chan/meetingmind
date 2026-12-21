import { MemoryRateLimitStore, RedisLike, RedisRateLimitStore } from "../src/gateway/rate-limit.store";

/** Redis giả dùng chung giữa nhiều bản gateway: một bảng đếm duy nhất. */
function sharedRedis() {
    const counts = new Map<string, { count: number; expireAt: number }>();
    let down = false;
    const redis = {
        eval: jest.fn(async (_script: string, _n: number, key: string, windowMs: number) => {
            if (down) throw new Error("Connection is closed.");
            const now = Date.now();
            let entry = counts.get(key);
            if (!entry || entry.expireAt <= now) {
                entry = { count: 0, expireAt: now + Number(windowMs) };
                counts.set(key, entry);
            }
            entry.count++;
            return [entry.count, entry.expireAt - now];
        }),
        quit: jest.fn(async () => "OK"),
    };
    return { redis: redis as unknown as RedisLike, setDown: (v: boolean) => (down = v), counts };
}

describe("bộ đếm giới hạn tần suất", () => {
    it("hai bản gateway dùng chung Redis: đếm cộng dồn, không mỗi bản một bộ đếm", async () => {
        const { redis } = sharedRedis();
        const a = new RedisRateLimitStore(redis, new MemoryRateLimitStore(60_000));
        const b = new RedisRateLimitStore(redis, new MemoryRateLimitStore(60_000));

        await a.hit("auth:1.2.3.4", 60_000);
        await b.hit("auth:1.2.3.4", 60_000);
        const third = await a.hit("auth:1.2.3.4", 60_000);

        expect(third.count).toBe(3);
        expect(third.resetAt).toBeGreaterThan(Date.now());
        await a.close();
        await b.close();
    });

    it("Redis lỗi: vẫn giới hạn bằng bộ đếm trong bộ nhớ, Redis sống lại thì đếm chung tiếp", async () => {
        const { redis, setDown } = sharedRedis();
        const store = new RedisRateLimitStore(redis, new MemoryRateLimitStore(60_000));

        await store.hit("api:u:1", 60_000);
        setDown(true);
        expect((await store.hit("api:u:1", 60_000)).count).toBe(1);
        expect((await store.hit("api:u:1", 60_000)).count).toBe(2);
        setDown(false);
        expect((await store.hit("api:u:1", 60_000)).count).toBe(2);
        await store.close();
    });

    it("cửa sổ hết hạn thì đếm lại từ 1 (bộ nhớ)", async () => {
        const store = new MemoryRateLimitStore(50);
        await store.hit("k", 50);
        await store.hit("k", 50);
        await new Promise((r) => setTimeout(r, 70));
        expect((await store.hit("k", 50)).count).toBe(1);
        await store.close();
    });
});
