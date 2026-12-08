import { AmqpConnection, RabbitSubscribe } from "@golevelup/nestjs-rabbitmq";
import {
    BotChatAnsweredPayload,
    BotChatAskedPayload,
    CORE_EVENTS_QUEUE,
    EventEnvelope,
    EventType,
    MEETINGMIND_EXCHANGE,
} from "@module/messaging/common/constant";
import { MessageDedupService } from "@module/messaging/services/message-dedup.service";
import { Injectable, Logger } from "@nestjs/common";
import { randomUUID } from "crypto";
import { KnowledgeService } from "../services/knowledge.service";

const CONSUMER = "core.bot-chat";

/** Câu hỏi chờ lâu hơn thế thì bot-worker đã thôi đợi: khỏi tốn lượt gọi AI. */
const STALE_MS = 90_000;

/** Câu hỏi gửi bot trong chat Google Meet: tra tài liệu dự án, trả lời thẳng cho bot-worker. */
@Injectable()
export class BotChatConsumer {
    private readonly logger = new Logger(BotChatConsumer.name);

    constructor(
        private readonly knowledgeService: KnowledgeService,
        private readonly dedup: MessageDedupService,
        private readonly amqp: AmqpConnection,
    ) {}

    @RabbitSubscribe({
        exchange: MEETINGMIND_EXCHANGE,
        routingKey: EventType.BOT_CHAT_ASKED,
        queue: `${CORE_EVENTS_QUEUE}.bot-chat-asked`,
        queueOptions: { durable: true },
    })
    async onAsked(envelope: EventEnvelope<BotChatAskedPayload>) {
        const p = envelope?.payload;
        if (
            !p?.botSessionId ||
            !p.questionId ||
            !p.replyTo ||
            !p.question?.trim()
        ) {
            this.logger.error(
                `Bỏ tin ${EventType.BOT_CHAT_ASKED} sai định dạng (eventId=${envelope?.eventId})`,
            );
            return;
        }
        if (Date.now() - new Date(envelope.occurredAt).getTime() > STALE_MS) {
            this.logger.warn(`Bỏ câu hỏi chat ${p.questionId} đã quá hạn chờ`);
            return;
        }
        if (!(await this.dedup.claim(envelope.eventId, CONSUMER))) return;

        const result = await this.knowledgeService.answerForBot(p);
        if (!result) return;
        const reply: EventEnvelope<BotChatAnsweredPayload> = {
            eventId: randomUUID(),
            eventType: EventType.BOT_CHAT_ANSWERED,
            eventVersion: 1,
            occurredAt: new Date().toISOString(),
            workspaceId: envelope.workspaceId,
            correlationId: envelope.correlationId,
            payload: {
                botSessionId: p.botSessionId,
                questionId: p.questionId,
                answer: result.answer,
                insufficient: result.insufficient,
            },
        };
        // Exchange mặc định, routing key = tên queue trả lời của bot-worker.
        await this.amqp.publish("", p.replyTo, reply, {
            messageId: reply.eventId,
            contentType: "application/json",
        });
    }
}
