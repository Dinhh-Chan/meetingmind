import { RabbitSubscribe } from "@golevelup/nestjs-rabbitmq";
import {
    EventEnvelope,
    EventType,
    INTEGRATION_JOBS_QUEUE,
    MEETINGMIND_EXCHANGE,
    TaskUpdatedPayload,
} from "@module/messaging/common/constant";
import { MessageDedupService } from "@module/messaging/services/message-dedup.service";
import { Injectable, Logger } from "@nestjs/common";
import { TrelloTwoWayService } from "../services/trello-two-way.service";

const CONSUMER = "integration.task-update";

/** Chờ một nhịp trước khi trả tin về queue (lỗi DB/RabbitMQ chập chờn). */
const RETRY_DELAY_MS = 5000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Task đã đẩy ra Trello vừa được sửa trong MeetingMind: sửa thẻ cho khớp. */
@Injectable()
export class TaskUpdateConsumer {
    private readonly logger = new Logger(TaskUpdateConsumer.name);

    constructor(
        private readonly twoWay: TrelloTwoWayService,
        private readonly dedup: MessageDedupService,
    ) {}

    @RabbitSubscribe({
        exchange: MEETINGMIND_EXCHANGE,
        routingKey: EventType.TASK_UPDATED,
        // Trùng tham số Core tự dựng sẵn (DOWNSTREAM_QUEUES), lệch là PRECONDITION_FAILED.
        queue: `${INTEGRATION_JOBS_QUEUE}.task-update`,
        queueOptions: { durable: true },
    })
    async onTaskUpdated(envelope: EventEnvelope<TaskUpdatedPayload>) {
        const payload = envelope?.payload;
        if (!envelope?.eventId || !payload?.actionItemId || !payload?.task) {
            this.logger.error(
                `Bỏ tin ${EventType.TASK_UPDATED} sai định dạng (eventId=${envelope?.eventId})`,
            );
            return;
        }
        if (!(await this.dedup.claim(envelope.eventId, CONSUMER))) {
            return;
        }
        try {
            await this.twoWay.pushUpdate(payload);
        } catch (err) {
            this.logger.error(
                `Cập nhật thẻ cho task ${payload.actionItemId} lỗi, sẽ giao lại: ${err?.message}`,
            );
            await this.dedup
                .release(envelope.eventId, CONSUMER)
                .catch(() => undefined);
            await sleep(RETRY_DELAY_MS);
            throw err;
        }
    }
}
