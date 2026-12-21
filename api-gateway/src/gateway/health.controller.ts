import { Controller, Get, Inject, Res } from "@nestjs/common";
import type { Response } from "express";
import { GATEWAY_CONFIG, GatewayConfig } from "./config";

/**
 * Gateway còn sống và gọi được các service phía sau không (Docker healthcheck,
 * giám sát). 200 khi core-service khoẻ (mọi API giao diện đi qua core);
 * integration-service hỏng chỉ làm trạng thái thành "degraded" nhưng vẫn 200.
 */
@Controller()
export class HealthController {
    constructor(@Inject(GATEWAY_CONFIG) private readonly config: GatewayConfig) {}

    private async probe(url: string) {
        const started = Date.now();
        const ok = await fetch(url, { signal: AbortSignal.timeout(3000) })
            .then((r) => r.ok)
            .catch(() => false);
        return { ok, ms: Date.now() - started };
    }

    @Get(["health", "gateway/health"])
    async health(@Res() res: Response) {
        const [core, integration] = await Promise.all([
            this.probe(`${this.config.coreUrl}/health`),
            this.probe(`${this.config.integrationUrl}/health`),
        ]);
        const status = !core.ok ? "down" : integration.ok ? "ok" : "degraded";
        res.status(core.ok ? 200 : 503).json({
            service: "api-gateway",
            status,
            upstreams: { core, integration },
        });
    }
}
