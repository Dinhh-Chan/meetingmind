import { AmqpConnection } from "@golevelup/nestjs-rabbitmq";
import { OutboxStatus } from "@module/outbox-event/common/constant";
import { OutboxEvent } from "@module/outbox-event/entities/outbox-event.entity";
import { OutboxEventModel } from "@module/outbox-event/models/outbox-event.model";
import { OutboxEventService } from "@module/outbox-event/services/outbox-event.service";
import { Injectable, Logger } from "@nestjs/common";
import { Interval } from "@nestjs/schedule";
import { Transaction } from "sequelize";
import { Sequelize } from "sequelize-typescript";
import { EventEnvelope, MEETINGMIND_EXCHANGE } from "../common/constant";

const BATCH_SIZE = 50;
const MAX_RETRY = 5;

/**
 * Đọc `outbox_events` đang chờ rồi đẩy lên RabbitMQ.
 *
 * Chạy theo chu kỳ thay vì đẩy ngay lúc ghi, để lệnh ghi nghiệp vụ không phụ
 * thuộc vào việc RabbitMQ có sống hay không. RabbitMQ chết thì event nằm lại
 * trong bảng và được đẩy khi nó sống lại.
 *
 * Mỗi lượt "nhận" một lô bằng `SELECT … FOR UPDATE SKIP LOCKED` trong một giao
 * dịch: chạy nhiều bản core cùng lúc thì mỗi bản lấy một lô khác nhau, không
 * phát trùng; bản nào chết giữa chừng thì giao dịch rollback, hàng được nhả ra
 * cho bản khác.
 */
@Injectable()
export class OutboxPublisherService {
    private readonly logger = new Logger(OutboxPublisherService.name);
    private running = false;

    constructor(
        private readonly outboxEventService: OutboxEventService,
        private readonly amqp: AmqpConnection,
        private readonly sequelize: Sequelize,
    ) {}

    @Interval(2000)
    async flush() {
        // Không cho hai lượt chồng nhau khi RabbitMQ chậm.
        if (this.running) {
            return;
        }
        this.running = true;
        let tx: Transaction | undefined;
        try {
            tx = await this.sequelize.transaction();
            const rows = await OutboxEventModel.findAll({
                where: { status: OutboxStatus.PENDING },
                order: [["createdAt", "ASC"]],
                limit: BATCH_SIZE,
                transaction: tx,
                lock: Transaction.LOCK.UPDATE,
                skipLocked: true,
            });
            for (const row of rows) {
                await this.publishOne(row.get({ plain: true }) as OutboxEvent, tx);
            }
            await tx.commit();
        } catch (err) {
            await tx?.rollback().catch(() => undefined);
            this.logger.error(`Không đọc được outbox: ${err.message}`);
        } finally {
            this.running = false;
        }
    }

    private async publishOne(event: OutboxEvent, tx: Transaction) {
        const envelope = event.payload as unknown as EventEnvelope;
        try {
            await this.amqp.publish(
                MEETINGMIND_EXCHANGE,
                event.eventType,
                envelope,
                { messageId: envelope.eventId, persistent: true },
            );
            await this.outboxEventService.updateById(
                null,
                event._id,
                { status: OutboxStatus.PUBLISHED, publishedAt: new Date() },
                { transaction: tx } as never,
            );
            this.logger.log(
                `Đã phát ${event.eventType} (${envelope.eventId})`,
            );
        } catch (err) {
            const retryCount = (event.retryCount ?? 0) + 1;
            await this.outboxEventService.updateById(
                null,
                event._id,
                {
                    retryCount,
                    // Quá số lần thử thì để lại trạng thái failed cho người kiểm tra,
                    // không im lặng bỏ qua.
                    ...(retryCount >= MAX_RETRY
                        ? { status: OutboxStatus.FAILED }
                        : {}),
                },
                { transaction: tx } as never,
            );
            this.logger.warn(
                `Phát ${event.eventType} lỗi lần ${retryCount}: ${err.message}`,
            );
        }
    }
}
