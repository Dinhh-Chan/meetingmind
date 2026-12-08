import { RabbitSubscribe } from "@golevelup/nestjs-rabbitmq";
import {
    CORE_EVENTS_QUEUE,
    EventEnvelope,
    EventType,
    MEETINGMIND_EXCHANGE,
    TaskExternalChangedPayload,
} from "@module/messaging/common/constant";
import { MessageDedupService } from "@module/messaging/services/message-dedup.service";
import { Injectable } from "@nestjs/common";
import { WorkflowService } from "../services/workflow.service";

const CONSUMER = "core.task-external";

/** Nhận thay đổi của thẻ Trello liên kết (đồng bộ chiều Trello → MeetingMind). */
@Injectable()
export class TaskExternalConsumer {
    constructor(
        private readonly workflowService: WorkflowService,
        private readonly dedup: MessageDedupService,
    ) {}

    @RabbitSubscribe({
        exchange: MEETINGMIND_EXCHANGE,
        routingKey: EventType.TASK_EXTERNAL_CHANGED,
        queue: `${CORE_EVENTS_QUEUE}.task-external-changed`,
        queueOptions: { durable: true },
    })
    async onTaskExternalChanged(
        envelope: EventEnvelope<TaskExternalChangedPayload>,
    ) {
        if (!envelope?.payload?.actionItemId) return;
        if (!(await this.dedup.claim(envelope.eventId, CONSUMER))) {
            return;
        }
        await this.workflowService.onTaskExternalChanged(envelope.payload);
    }
}
