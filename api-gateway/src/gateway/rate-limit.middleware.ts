import { Inject, Injectable, NestMiddleware, OnModuleDestroy } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import type { NextFunction, Request, Response } from "express";
import { GATEWAY_CONFIG, GatewayConfig } from "./config";
import { reply } from "./reply";
import { isAuthLimited } from "./routes";

import { createRateLimitStore, RateLimitStore } from "./rate-limit.store";

/**
 * Giới hạn số request theo cửa sổ cố định. Có GATEWAY_REDIS_URL thì đếm chung
 * trong Redis (chạy được nhiều bản gateway), không thì đếm trong bộ nhớ.
 * Đăng nhập, đăng ký đếm theo IP với hạn mức thấp; còn lại đếm theo người dùng
 * khi có token (nhiều người chung IP văn phòng), không thì theo IP.
 */
@Injectable()
export class RateLimitMiddleware implements NestMiddleware, OnModuleDestroy {
    private readonly store: RateLimitStore;

    constructor(
        @Inject(GATEWAY_CONFIG) private readonly config: GatewayConfig,
        private readonly jwt: JwtService,
    ) {
        this.store = createRateLimitStore(config.rateLimit.redisUrl, config.rateLimit.windowMs);
    }

    async onModuleDestroy() {
        await this.store.close();
    }

    async use(req: Request, res: Response, next: NextFunction) {
        const { windowMs, max, authMax } = this.config.rateLimit;
        const auth = isAuthLimited(req.path);
        const key = auth ? `auth:${req.ip}` : `api:${this.userOf(req) ?? req.ip}`;
        const limit = auth ? authMax : max;
        const bucket = await this.store.hit(key, windowMs);
        const now = Date.now();
        res.setHeader("RateLimit-Limit", limit);
        res.setHeader("RateLimit-Remaining", Math.max(0, limit - bucket.count));
        if (bucket.count > limit) {
            res.setHeader("Retry-After", Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)));
            return reply(
                res,
                429,
                "error-too-many-requests",
                auth
                    ? "Thử đăng nhập quá nhiều lần, đợi một phút rồi thử lại"
                    : "Gửi quá nhiều yêu cầu, thử lại sau ít giây",
            );
        }
        next();
    }

    /** Chỉ để gom nhóm: token giả sẽ bị chặn ở bước kiểm tra token ngay sau. */
    private userOf(req: Request): string | null {
        const header = req.headers.authorization;
        if (!header?.startsWith("Bearer ")) return null;
        const payload = this.jwt.decode(header.slice(7).trim()) as { sub?: unknown } | null;
        return payload && typeof payload.sub === "string" ? `u:${payload.sub}` : null;
    }
}
