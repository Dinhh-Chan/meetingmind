import { AmqpConnection } from "@golevelup/nestjs-rabbitmq";
import { Controller, Get, Res } from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import { ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import type { Response } from "express";
import { Sequelize } from "sequelize-typescript";

@Controller()
@ApiTags("App")
export class AppController {
    constructor(
        private readonly sequelize: Sequelize,
        private readonly moduleRef: ModuleRef,
    ) {}

    @Get("app/timestamp")
    async getTimestamp() {
        const now = Date.now();
        return now;
    }

    /** Database và RabbitMQ dùng được thì 200, không thì 503. */
    @Get("health")
    @ApiOperation({ summary: "Kiểm tra sức khoẻ integration-service (database, RabbitMQ)" })
    @ApiResponse({ status: 200, description: "Sẵn sàng" })
    @ApiResponse({ status: 503, description: "Database hoặc RabbitMQ không dùng được" })
    async health(@Res() res: Response) {
        const started = Date.now();
        const database = await this.sequelize
            .query("SELECT 1")
            .then(() => true)
            .catch(() => false);
        let rabbitmq = false;
        try {
            rabbitmq = this.moduleRef.get(AmqpConnection, { strict: false })?.connected ?? false;
        } catch {
            rabbitmq = false;
        }
        const ok = database && rabbitmq;
        res.status(ok ? 200 : 503).json({
            service: "integration-service",
            status: ok ? "ok" : "degraded",
            checks: { database, rabbitmq },
            ms: Date.now() - started,
        });
    }
}
