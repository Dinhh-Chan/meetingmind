import { Logger } from "@nestjs/common";
import Redis from "ioredis";

/** Số lần gọi trong cửa sổ hiện tại của một khoá và thời điểm cửa sổ hết hạn. */
export type Hit = { count: number; resetAt: number };

export interface RateLimitStore {
    hit(key: string, windowMs: number): Promise<Hit>;
    close(): Promise<void>;
}

/** Đếm trong bộ nhớ: chỉ đúng khi chạy MỘT bản gateway. */
export class MemoryRateLimitStore implements RateLimitStore {
    private readonly hits = new Map<string, Hit>();
    private readonly sweep: NodeJS.Timeout;

    constructor(windowMs: number) {
        this.sweep = setInterval(() => {
            const now = Date.now();
            for (const [key, bucket] of this.hits) if (bucket.resetAt <= now) this.hits.delete(key);
        }, windowMs);
        this.sweep.unref();
    }

    async hit(key: string, windowMs: number): Promise<Hit> {
        const now = Date.now();
        let bucket = this.hits.get(key);
        if (!bucket || bucket.resetAt <= now) {
            bucket = { count: 0, resetAt: now + windowMs };
            this.hits.set(key, bucket);
        }
        bucket.count++;
        return { ...bucket };
    }

    async close() {
        clearInterval(this.sweep);
    }
}

/**
 * Tăng bộ đếm và đặt hạn cửa sổ trong MỘT lệnh Lua (nguyên tử): nhiều bản
 * gateway cùng gọi vẫn đếm đúng, không bản nào đặt lại hạn của bản khác.
 */
const HIT_SCRIPT = `
local c = redis.call('INCR', KEYS[1])
if c == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]); ttl = tonumber(ARGV[1]) end
return {c, ttl}
`;

/** Phần Redis mà bộ đếm dùng; tách ra để kiểm thử bằng bản giả. */
export type RedisLike = Pick<Redis, "eval" | "quit">;

/**
 * Đếm chung trong Redis để chạy được nhiều bản gateway sau một bộ cân bằng tải.
 * Redis lỗi hoặc chậm thì đếm tạm trong bộ nhớ của bản này (vẫn có giới hạn,
 * chỉ không chia sẻ) thay vì chặn hoặc thả cửa mọi request.
 */
export class RedisRateLimitStore implements RateLimitStore {
    private readonly logger = new Logger("RateLimit");
    private degraded = false;

    constructor(
        private readonly redis: RedisLike,
        private readonly fallback: RateLimitStore,
        private readonly prefix = "gw:rl:",
    ) {}

    async hit(key: string, windowMs: number): Promise<Hit> {
        try {
            const [count, ttl] = (await this.redis.eval(HIT_SCRIPT, 1, this.prefix + key, windowMs)) as [number, number];
            if (this.degraded) {
                this.degraded = false;
                this.logger.log("Redis đã trở lại, đếm chung trong Redis");
            }
            return { count: Number(count), resetAt: Date.now() + Number(ttl) };
        } catch (err) {
            if (!this.degraded) {
                this.degraded = true;
                this.logger.warn(`Redis lỗi (${(err as Error).message}), tạm đếm trong bộ nhớ`);
            }
            return this.fallback.hit(key, windowMs);
        }
    }

    async close() {
        await this.fallback.close();
        await this.redis.quit().catch(() => undefined);
    }
}

/** Có địa chỉ Redis thì đếm chung trong Redis, không thì đếm trong bộ nhớ. */
export function createRateLimitStore(redisUrl: string | undefined, windowMs: number): RateLimitStore {
    const memory = new MemoryRateLimitStore(windowMs);
    if (!redisUrl) return memory;
    const redis = new Redis(redisUrl, {
        // Redis không trả lời thì lỗi ngay để dùng bộ đếm dự phòng, không xếp hàng chờ.
        enableOfflineQueue: false,
        maxRetriesPerRequest: 0,
        commandTimeout: 200,
        connectTimeout: 2000,
    });
    redis.on("error", () => undefined); // trạng thái đã được ghi ở hit()
    return new RedisRateLimitStore(redis, memory);
}
