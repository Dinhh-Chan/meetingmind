import { AmqpConnection } from "@golevelup/nestjs-rabbitmq";
import { Injectable, Logger } from "@nestjs/common";

/** Phần tin nhận được mà golevelup truyền cho handler (tham số thứ hai). */
export interface RawMessage {
    properties?: { headers?: Record<string, unknown> };
}

export const ATTEMPT_HEADER = "x-attempt";

/** Đuôi tên hàng đợi lỗi: `<queue>.dlq`. */
export const dlqOf = (queue: string) => `${queue}.dlq`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Thử lại có giới hạn và hàng đợi lỗi (DLQ) cho consumer RabbitMQ.
 *
 * Trước đây handler ném lỗi thì golevelup trả tin về queue (requeue) mãi mãi:
 * một tin hỏng ("poison message") quay vòng vô hạn, chiếm consumer và tràn log.
 * Giờ mỗi tin mang header `x-attempt`; lỗi thì gửi lại vào chính queue đó với
 * lần thử +1 (chờ tăng dần), quá `maxAttempts` thì chuyển sang `<queue>.dlq`
 * kèm lý do để người vận hành xem và gửi lại (`replay`).
 *
 * Không đổi tham số của queue gốc (x-dead-letter-exchange) vì queue đã tồn tại
 * trên máy chủ: khai báo lại khác tham số là lỗi PRECONDITION_FAILED.
 */
@Injectable()
export class DeadLetterService {
    private readonly logger = new Logger(DeadLetterService.name);
    readonly maxAttempts = Math.max(1, Number(process.env.CONSUMER_MAX_ATTEMPTS ?? 3));
    readonly retryDelayMs = Math.max(0, Number(process.env.CONSUMER_RETRY_DELAY_MS ?? 2000));
    private readonly declared = new Set<string>();

    constructor(private readonly amqp: AmqpConnection) {}

    attemptOf(raw?: RawMessage): number {
        const n = Number(raw?.properties?.headers?.[ATTEMPT_HEADER] ?? 1);
        return Number.isFinite(n) && n >= 1 ? n : 1;
    }

    private async ensureDlq(queue: string) {
        const dlq = dlqOf(queue);
        if (!this.declared.has(dlq)) {
            await this.amqp.channel.assertQueue(dlq, { durable: true });
            this.declared.add(dlq);
        }
        return dlq;
    }

    /**
     * Gọi trong catch của handler, rồi return bình thường (tin gốc được ack).
     * Trả về "retried" hoặc "dead-lettered".
     */
    async handleFailure(queue: string, message: unknown, raw: RawMessage | undefined, error: string) {
        const attempt = this.attemptOf(raw);
        if (attempt < this.maxAttempts) {
            await sleep(this.retryDelayMs * attempt);
            await this.amqp.publish("", queue, message, {
                persistent: true,
                headers: { [ATTEMPT_HEADER]: attempt + 1, "x-last-error": error.slice(0, 500) },
            });
            this.logger.warn(`${queue}: lỗi lần ${attempt}/${this.maxAttempts}, gửi lại: ${error}`);
            return "retried" as const;
        }
        const dlq = await this.ensureDlq(queue);
        await this.amqp.publish("", dlq, message, {
            persistent: true,
            headers: {
                [ATTEMPT_HEADER]: attempt,
                "x-original-queue": queue,
                "x-error": error.slice(0, 500),
                "x-failed-at": new Date().toISOString(),
            },
        });
        this.logger.error(`${queue}: lỗi ${attempt} lần, chuyển vào ${dlq}: ${error}`);
        return "dead-lettered" as const;
    }

    /** Số tin đang nằm trong hàng đợi lỗi của từng queue. */
    async stats(queues: string[]) {
        const out: { queue: string; dlq: string; messages: number }[] = [];
        for (const queue of queues) {
            const dlq = await this.ensureDlq(queue);
            const info = await this.amqp.channel.checkQueue(dlq);
            out.push({ queue, dlq, messages: info.messageCount });
        }
        return out;
    }

    /** Đưa tối đa `limit` tin từ DLQ về queue gốc, đếm lại lần thử từ 1. */
    async replay(queue: string, limit = 100) {
        const dlq = await this.ensureDlq(queue);
        let moved = 0;
        while (moved < limit) {
            const msg = await this.amqp.channel.get(dlq, { noAck: false });
            if (!msg) break;
            await this.amqp.publish("", queue, JSON.parse(msg.content.toString()), {
                persistent: true,
                headers: { [ATTEMPT_HEADER]: 1, "x-replayed-at": new Date().toISOString() },
            });
            this.amqp.channel.ack(msg);
            moved += 1;
        }
        return { queue, dlq, replayed: moved };
    }
}
