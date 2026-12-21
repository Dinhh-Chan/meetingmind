import { Inject, Injectable, Logger, NestMiddleware } from "@nestjs/common";
import type { Request, Response } from "express";
import { request as httpRequest, type ClientRequest, type IncomingMessage, type OutgoingHttpHeaders } from "http";
import { request as httpsRequest } from "https";
import { GATEWAY_CONFIG, GatewayConfig } from "./config";
import { reply } from "./reply";
import { resolveUpstream, Upstream } from "./routes";

/** Header chỉ có nghĩa trên từng chặng kết nối, không chuyển tiếp. */
const HOP_BY_HOP = new Set([
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "host",
]);

/** Không kết nối được: request chưa tới service phía sau, gửi lại không tạo bản trùng. */
const NOT_DELIVERED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);
/** Gửi lại được dù không biết request đã tới nơi chưa: không đổi dữ liệu. */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

class UpstreamTimeout extends Error {}

const forwardable = (headers: Record<string, string | string[] | undefined>) => {
    const out: OutgoingHttpHeaders = {};
    for (const [key, value] of Object.entries(headers)) {
        if (value !== undefined && !HOP_BY_HOP.has(key)) out[key] = value;
    }
    return out;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Chuyển tiếp nguyên luồng request (kể cả tệp ghi âm lớn, không đọc hết vào
 * bộ nhớ) tới service phía sau và trả nguyên phản hồi về. Gateway chỉ định
 * tuyến và áp chính sách (timeout, thử lại, giới hạn tần suất, token); không
 * chứa luật nghiệp vụ.
 *
 * Lỗi hạ tầng trả rõ ràng: quá giờ chờ → 504, không kết nối được → 503.
 * Lỗi nghiệp vụ 4xx của service được trả nguyên.
 */
@Injectable()
export class ProxyMiddleware implements NestMiddleware {
    private readonly logger = new Logger("Proxy");

    constructor(@Inject(GATEWAY_CONFIG) private readonly config: GatewayConfig) {}

    private base(upstream: Upstream) {
        return upstream === "integration" ? this.config.integrationUrl : this.config.coreUrl;
    }

    async use(req: Request, res: Response) {
        const target = resolveUpstream(req.path);
        const query = req.originalUrl.slice(req.originalUrl.indexOf("?") >= 0 ? req.originalUrl.indexOf("?") : req.originalUrl.length);
        const url = new URL(`${this.base(target.upstream)}${target.path}${query}`);
        const headers = forwardable(req.headers);
        const peer = req.socket.remoteAddress ?? "";
        const forwardedFor = req.headers["x-forwarded-for"];
        headers["x-forwarded-for"] = forwardedFor ? `${forwardedFor}, ${peer}` : peer;
        headers["x-forwarded-proto"] ??= req.protocol;
        headers["x-forwarded-host"] ??= req.headers.host ?? "";

        // Request có thân (tải tệp) đã được pipe đi, không gửi lại được.
        const retryable = SAFE_METHODS.has(req.method);
        const maxAttempts = retryable ? 1 + this.config.retry.attempts : 1;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            const outcome = await this.forward(req, res, url, headers, target.upstream);
            if (outcome === "done") return;
            const lastAttempt = attempt === maxAttempts;
            if (outcome.code && NOT_DELIVERED.has(outcome.code) && !lastAttempt && !res.headersSent) {
                res.setHeader("x-gateway-retries", String(attempt));
                await sleep(this.config.retry.delayMs * attempt);
                continue;
            }
            this.logger.warn(`${req.method} ${req.path} → ${target.upstream}: ${outcome.message} (lần ${attempt})`);
            if (outcome.timeout) {
                return reply(res, 504, "error-gateway-timeout", "Dịch vụ phản hồi quá lâu, thử lại sau");
            }
            return reply(res, 503, "error-service-unavailable", "Dịch vụ tạm thời không phản hồi, thử lại sau");
        }
    }

    /** "done" khi đã trả phản hồi của service; không thì lỗi kết nối để quyết định thử lại. */
    private forward(
        req: Request,
        res: Response,
        url: URL,
        headers: OutgoingHttpHeaders,
        upstream: Upstream,
    ): Promise<"done" | { timeout: boolean; code?: string; message: string }> {
        return new Promise((resolve) => {
            const send = url.protocol === "https:" ? httpsRequest : httpRequest;
            let settled = false;
            const finish = (v: "done" | { timeout: boolean; code?: string; message: string }) => {
                if (!settled) {
                    settled = true;
                    resolve(v);
                }
            };
            const outgoing: ClientRequest = send(
                url,
                { method: req.method, headers, timeout: this.config.upstreamTimeoutMs },
                (answer: IncomingMessage) => {
                    res.setHeader("x-upstream", upstream);
                    res.writeHead(answer.statusCode ?? 502, forwardable(answer.headers));
                    answer.pipe(res);
                    answer.on("end", () => finish("done"));
                    answer.on("error", () => finish("done"));
                },
            );
            outgoing.on("timeout", () => outgoing.destroy(new UpstreamTimeout("timeout")));
            outgoing.on("error", (err: NodeJS.ErrnoException) => {
                if (res.headersSent) {
                    res.destroy();
                    return finish("done");
                }
                finish({ timeout: err instanceof UpstreamTimeout, code: err.code, message: err.message });
            });
            // Người dùng huỷ giữa chừng (đóng tab khi đang tải lên): dừng luôn request phía sau.
            res.on("close", () => {
                if (!res.writableFinished) outgoing.destroy();
                finish("done");
            });
            if (SAFE_METHODS.has(req.method) && req.readableEnded) outgoing.end();
            else if (SAFE_METHODS.has(req.method) && !req.readable) outgoing.end();
            else req.pipe(outgoing);
        });
    }
}
