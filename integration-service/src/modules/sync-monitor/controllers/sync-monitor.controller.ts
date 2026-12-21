import { JwtAuthGuard } from "@common/guard/jwt-auth.guard";
import { ApiError } from "@config/exception/api-error";
import { AmqpConnection } from "@golevelup/nestjs-rabbitmq";
import {
    EventEnvelope,
    EventType,
    INTEGRATION_JOBS_QUEUE,
    MEETINGMIND_EXCHANGE,
    TaskSyncRequestedPayload,
} from "@module/messaging/common/constant";
import { DeadLetterService } from "@module/messaging/services/dead-letter.service";
import { SyncJobStatus } from "@module/sync-job/common/constant";
import { SyncJob } from "@module/sync-job/entities/sync-job.entity";
import { SyncJobService } from "@module/sync-job/services/sync-job.service";
import {
    Controller,
    Get,
    Headers,
    HttpCode,
    HttpStatus,
    Param,
    Post,
    Query,
    UseGuards,
} from "@nestjs/common";
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiQuery, ApiResponse, ApiTags } from "@nestjs/swagger";
import { randomUUID } from "crypto";
import { CoreAccessClient } from "../services/core-access.client";

const QUEUES = [`${INTEGRATION_JOBS_QUEUE}.task-sync`, `${INTEGRATION_JOBS_QUEUE}.task-update`];

/** Bỏ trường nội bộ trước khi trả ra ngoài. */
const view = (job: SyncJob) => ({
    _id: job._id,
    workspaceId: job.workspaceId,
    type: job.type,
    status: job.status,
    provider: String(job.idempotencyKey ?? "").split(":").pop(),
    actionItemId: job.payload?.actionItemId,
    title: job.payload?.task?.title,
    error: job.error ?? null,
    retryCount: job.retryCount,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
});

/**
 * Theo dõi và xử lý các lần đồng bộ công việc ra Trello/Telegram.
 * Gọi qua gateway: `/integration/sync-jobs/...`.
 */
@ApiTags("Sync jobs")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller()
export class SyncMonitorController {
    constructor(
        private readonly syncJobService: SyncJobService,
        private readonly access: CoreAccessClient,
        private readonly deadLetters: DeadLetterService,
        private readonly amqp: AmqpConnection,
    ) {}

    @Get("sync-jobs")
    @ApiOperation({ summary: "Danh sách lần đồng bộ của một workspace (chủ/quản trị viên)" })
    @ApiQuery({ name: "workspaceId", required: true })
    @ApiQuery({ name: "status", required: false, enum: SyncJobStatus })
    @ApiQuery({ name: "limit", required: false, type: Number })
    @ApiResponse({ status: 200, description: "Danh sách, mới nhất trước" })
    @ApiResponse({ status: 400, description: "Thiếu workspaceId hoặc status sai" })
    @ApiResponse({ status: 403, description: "Không phải chủ/quản trị viên workspace" })
    @ApiResponse({ status: 503, description: "Không hỏi được quyền từ core-service" })
    async list(
        @Headers("authorization") authorization: string,
        @Query("workspaceId") workspaceId: string,
        @Query("status") status?: string,
        @Query("limit") limit?: string,
    ) {
        if (status && !Object.values(SyncJobStatus).includes(status as SyncJobStatus)) {
            throw ApiError.BadRequest("error-invalid-status", { status });
        }
        await this.access.assertManager(authorization, workspaceId);
        const max = Math.min(100, Math.max(1, Number(limit) || 20));
        const rows = await this.syncJobService.getMany(
            null,
            { workspaceId, ...(status ? { status: status as SyncJobStatus } : {}) },
            { sort: { createdAt: -1 } as never },
        );
        return rows.slice(0, max).map(view);
    }

    @Get("sync-jobs/:id")
    @ApiOperation({ summary: "Chi tiết một lần đồng bộ" })
    @ApiResponse({ status: 200 })
    @ApiResponse({ status: 403, description: "Không phải chủ/quản trị viên workspace của job" })
    @ApiResponse({ status: 404, description: "Không có job này" })
    async detail(@Headers("authorization") authorization: string, @Param("id") id: string) {
        const job = await this.load(id);
        await this.access.assertManager(authorization, job.workspaceId);
        return view(job);
    }

    /**
     * Quy tắc nghiệp vụ: chỉ job FAILED mới được thử lại. Job đã thành công
     * thử lại sẽ tạo thẻ Trello / tin Telegram trùng; job đang chạy thì chờ.
     */
    @Post("sync-jobs/:id/retry")
    @HttpCode(HttpStatus.ACCEPTED)
    @ApiOperation({ summary: "Thử lại một lần đồng bộ đã thất bại" })
    @ApiResponse({ status: 202, description: "Đã xếp hàng đồng bộ lại" })
    @ApiResponse({ status: 403, description: "Không phải chủ/quản trị viên workspace của job" })
    @ApiResponse({ status: 404, description: "Không có job này" })
    @ApiResponse({ status: 409, description: "Job không ở trạng thái thất bại" })
    async retry(@Headers("authorization") authorization: string, @Param("id") id: string) {
        const job = await this.load(id);
        await this.access.assertManager(authorization, job.workspaceId);
        if (job.status !== SyncJobStatus.FAILED) {
            throw ApiError.Conflict("error-sync-job-not-retryable", { status: job.status });
        }
        await this.syncJobService.updateById(null, job._id, { status: SyncJobStatus.QUEUED });
        const envelope: EventEnvelope<TaskSyncRequestedPayload> = {
            eventId: randomUUID(),
            eventType: EventType.TASK_SYNC_REQUESTED,
            eventVersion: 1,
            occurredAt: new Date().toISOString(),
            workspaceId: job.workspaceId,
            correlationId: job._id,
            payload: job.payload as TaskSyncRequestedPayload,
        };
        await this.amqp.publish(MEETINGMIND_EXCHANGE, EventType.TASK_SYNC_REQUESTED, envelope, { persistent: true });
        return { _id: job._id, status: SyncJobStatus.QUEUED, eventId: envelope.eventId };
    }

    @Get("dead-letters")
    @ApiOperation({ summary: "Số tin trong hàng đợi lỗi (vận hành)" })
    @ApiHeader({ name: "x-ops-key", required: true })
    @ApiResponse({ status: 200 })
    @ApiResponse({ status: 403, description: "Sai khoá vận hành" })
    async deadLetterStats(@Headers("x-ops-key") opsKey: string) {
        this.assertOps(opsKey);
        return { maxAttempts: this.deadLetters.maxAttempts, queues: await this.deadLetters.stats(QUEUES) };
    }

    @Post("dead-letters/replay")
    @ApiOperation({ summary: "Đưa tin trong hàng đợi lỗi về xử lý lại (vận hành)" })
    @ApiHeader({ name: "x-ops-key", required: true })
    @ApiQuery({ name: "queue", required: false, description: "task-sync (mặc định) hoặc task-update" })
    @ApiResponse({ status: 200 })
    @ApiResponse({ status: 400, description: "Tên hàng đợi sai" })
    @ApiResponse({ status: 403, description: "Sai khoá vận hành" })
    async replay(@Headers("x-ops-key") opsKey: string, @Query("queue") queue = "task-sync") {
        this.assertOps(opsKey);
        const full = `${INTEGRATION_JOBS_QUEUE}.${queue}`;
        if (!QUEUES.includes(full)) throw ApiError.BadRequest("error-invalid-queue", { queue });
        return this.deadLetters.replay(full);
    }

    private async load(id: string) {
        const job = await this.syncJobService.getById(null, id);
        if (!job) throw ApiError.NotFound("error-sync-job-not-found", { id });
        return job;
    }

    private assertOps(key: string | undefined) {
        const expected = process.env.INTEGRATION_OPS_KEY;
        if (!expected || key !== expected) throw ApiError.Forbidden("error-ops-key-invalid");
    }
}
