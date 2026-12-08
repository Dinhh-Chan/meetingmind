import { AmqpConnection } from "@golevelup/nestjs-rabbitmq";
import { ExternalSyncStatus } from "@module/external-task-link/common/constant";
import { ExternalTaskLink } from "@module/external-task-link/entities/external-task-link.entity";
import { ExternalTaskLinkService } from "@module/external-task-link/services/external-task-link.service";
import { IntegrationProvider } from "@module/integration/common/constant";
import {
    EventEnvelope,
    EventType,
    MEETINGMIND_EXCHANGE,
    TaskExternalChangedPayload,
    TaskUpdatedPayload,
} from "@module/messaging/common/constant";
import {
    Inject,
    Injectable,
    Logger,
    OnApplicationBootstrap,
    OnModuleDestroy,
} from "@nestjs/common";
import { randomUUID } from "crypto";
import { getSecrets, TASK_SYNC_CONFIG, TaskSyncConfig } from "../common/config";
import { redactSecrets } from "../common/format";
import { ProviderError } from "../common/provider-error";
import {
    cardUpdate,
    changesFromCard,
    collectCardChanges,
} from "../common/trello-sync";
import { IntegrationRegistryService } from "./integration-registry.service";
import { TrelloClient } from "./trello.client";

export type PushOutcome = "updated" | "unchanged" | "skipped" | "failed";

/**
 * Đồng bộ hai chiều task ↔ thẻ Trello đã liên kết (thẻ tạo lúc duyệt task).
 *
 * - MeetingMind → Trello: nhận `task.updated` (ảnh chụp task), sửa thẻ cho khớp:
 *   tên, cột theo trạng thái, ngày hạn, các dòng thông tin trong mô tả; task bị
 *   xoá thì lưu trữ thẻ.
 * - Trello → MeetingMind: vài giây một lần đọc hoạt động updateCard trên board
 *   (không cần địa chỉ công khai cho webhook), thẻ nào có liên kết thì gửi
 *   `task.external.changed` với giá trị hiện tại của các trường vừa đổi.
 *
 * Không lặp vòng: Core bỏ thay đổi trùng giá trị hiện có (tiếng vọng của chính
 * lần sửa thẻ ở trên) và không phát `task.updated` cho thay đổi đến từ Trello.
 */
@Injectable()
export class TrelloTwoWayService
    implements OnApplicationBootstrap, OnModuleDestroy
{
    private readonly logger = new Logger(TrelloTwoWayService.name);
    private readonly secrets: string[];
    private timer?: NodeJS.Timeout;
    private polling = false;
    /** Lỗi lần đọc trước: lỗi lặp lại mỗi chu kỳ chỉ ghi log một lần. */
    private lastPollError?: string;

    constructor(
        @Inject(TASK_SYNC_CONFIG) private readonly config: TaskSyncConfig,
        private readonly registry: IntegrationRegistryService,
        private readonly links: ExternalTaskLinkService,
        private readonly trello: TrelloClient,
        private readonly amqp: AmqpConnection,
    ) {
        this.secrets = getSecrets(config);
    }

    onApplicationBootstrap() {
        const seconds = this.config.trello?.pollSeconds ?? 0;
        if (!seconds) {
            return;
        }
        this.timer = setInterval(() => void this.tick(), seconds * 1000);
        this.timer.unref?.();
        this.logger.log(
            `Đọc thay đổi trên Trello mỗi ${seconds} giây (Trello → MeetingMind)`,
        );
    }

    onModuleDestroy() {
        clearInterval(this.timer);
    }

    /* ----------------------------------------- MeetingMind → Trello */

    async pushUpdate(payload: TaskUpdatedPayload): Promise<PushOutcome> {
        if (!this.registry.isConfigured(IntegrationProvider.TRELLO)) {
            return "skipped";
        }
        const integration = await this.registry.get(IntegrationProvider.TRELLO);
        const link = await this.links.getOne(null, {
            integrationId: integration._id,
            actionItemId: payload.actionItemId,
        });
        // Task chưa có thẻ (không đẩy ra Trello, hoặc đẩy lỗi): không có gì để sửa.
        if (
            !link?.externalId ||
            link.syncStatus !== ExternalSyncStatus.SYNCED
        ) {
            return "skipped";
        }
        try {
            const card = await this.trello.getCard(link.externalId);
            if (!card) {
                await this.markLink(link, "Thẻ Trello đã bị xoá");
                return "failed";
            }
            const { lists } = await this.trello.resolveStatusLists();
            const update = cardUpdate(card, payload, lists);
            const changed = Object.keys(update).length > 0;
            if (changed) {
                await this.trello.updateCard(card.id, update);
                this.logger.log(
                    `Cập nhật thẻ Trello ${card.id} theo task ${payload.actionItemId}: ${Object.keys(update).join(", ")}`,
                );
            }
            await this.markLink(link, null);
            return changed ? "updated" : "unchanged";
        } catch (err) {
            if (!(err instanceof ProviderError)) {
                throw err;
            }
            // List đích có thể đã bị đổi tên/xoá: lần sau tra lại cột.
            this.trello.forgetStatusLists();
            const error = this.redact(err.message);
            await this.markLink(link, error);
            this.logger.warn(
                `Không cập nhật được thẻ Trello của task ${payload.actionItemId}: ${error}`,
            );
            return "failed";
        }
    }

    private markLink(link: ExternalTaskLink, error: string | null) {
        return this.links.updateById(null, link._id, {
            lastError: error,
            ...(error ? {} : { lastSyncedAt: new Date() }),
        });
    }

    /* ----------------------------------------- Trello → MeetingMind */

    private async tick() {
        if (this.polling) {
            return;
        }
        this.polling = true;
        try {
            await this.poll();
            if (this.lastPollError) {
                this.logger.log(
                    "Đọc thay đổi trên Trello đã chạy lại bình thường",
                );
                this.lastPollError = undefined;
            }
        } catch (err) {
            const error = this.redact(err?.message || String(err));
            if (error !== this.lastPollError) {
                this.logger.warn(`Đọc thay đổi trên Trello lỗi: ${error}`);
            }
            this.lastPollError = error;
        } finally {
            this.polling = false;
        }
    }

    /**
     * Một lượt đọc hoạt động trên board kể từ lần trước. Trả số thay đổi đã gửi
     * Core. Lỗi thì không dời mốc: lượt sau đọc lại từ chỗ cũ.
     */
    async poll(): Promise<number> {
        if (!this.registry.isConfigured(IntegrationProvider.TRELLO)) {
            return 0;
        }
        const integration = await this.registry.get(IntegrationProvider.TRELLO);
        const { boardId, lists } = await this.trello.resolveStatusLists();
        const cursor =
            integration.config?.pollBoardId === boardId
                ? (integration.config?.pollCursor as string | undefined)
                : undefined;
        if (!cursor) {
            // Lần đầu (hoặc đổi board): bắt đầu từ bây giờ, không phát lại lịch sử cũ.
            const latest = await this.trello.boardActions(boardId, {
                limit: 1,
            });
            await this.registry.updateConfig(IntegrationProvider.TRELLO, {
                pollBoardId: boardId,
                pollCursor: latest.at(-1)?.id ?? new Date().toISOString(),
            });
            return 0;
        }

        const actions = await this.trello.boardActions(boardId, {
            since: cursor,
        });
        if (!actions.length) {
            return 0;
        }
        let sent = 0;
        for (const [cardId, activity] of collectCardChanges(actions)) {
            const link = await this.links.getOne(null, {
                integrationId: integration._id,
                externalId: cardId,
            });
            if (!link) {
                continue;
            }
            const card = await this.trello.getCard(cardId);
            if (!card) {
                continue;
            }
            const changes = changesFromCard(card, activity.fields, lists);
            if (!Object.keys(changes).length) {
                continue;
            }
            await this.publishExternalChange(link, {
                actionItemId: link.actionItemId,
                provider: "trello",
                changedAt: activity.changedAt,
                actor: activity.actor,
                changes,
            });
            sent += 1;
        }
        await this.registry.updateConfig(IntegrationProvider.TRELLO, {
            pollBoardId: boardId,
            pollCursor: actions.at(-1).id,
        });
        if (sent) {
            this.logger.log(`Gửi ${sent} thay đổi từ Trello cho Core`);
        }
        return sent;
    }

    private async publishExternalChange(
        link: ExternalTaskLink,
        payload: TaskExternalChangedPayload,
    ) {
        const envelope: EventEnvelope<TaskExternalChangedPayload> = {
            eventId: randomUUID(),
            eventType: EventType.TASK_EXTERNAL_CHANGED,
            eventVersion: 1,
            occurredAt: new Date().toISOString(),
            workspaceId: link.workspaceId,
            correlationId: link.actionItemId,
            payload,
        };
        await this.amqp.publish(
            MEETINGMIND_EXCHANGE,
            EventType.TASK_EXTERNAL_CHANGED,
            envelope,
            { messageId: envelope.eventId, persistent: true },
        );
    }

    private redact(text: string) {
        return redactSecrets(text, this.secrets);
    }
}
