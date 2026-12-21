import { DeadLetterService } from "./dead-letter.service";

function fakeAmqp() {
    const published: { exchange: string; key: string; msg: unknown; opts: any }[] = [];
    const queues = new Map<string, unknown[]>();
    const amqp: any = {
        publish: jest.fn(async (exchange: string, key: string, msg: unknown, opts: any) => {
            published.push({ exchange, key, msg, opts });
            if (exchange === "") queues.set(key, [...(queues.get(key) ?? []), msg]);
            return true;
        }),
        channel: {
            assertQueue: jest.fn(async () => ({})),
            checkQueue: jest.fn(async (q: string) => ({ messageCount: (queues.get(q) ?? []).length })),
            get: jest.fn(async (q: string) => {
                const list = queues.get(q) ?? [];
                const m = list.shift();
                return m ? { content: Buffer.from(JSON.stringify(m)) } : false;
            }),
            ack: jest.fn(),
        },
    };
    return { amqp, published, queues };
}

describe("DeadLetterService", () => {
    const Q = "meetingmind.integration.jobs.task-sync";
    let svc: DeadLetterService;
    let f: ReturnType<typeof fakeAmqp>;

    beforeEach(() => {
        process.env.CONSUMER_MAX_ATTEMPTS = "3";
        process.env.CONSUMER_RETRY_DELAY_MS = "0";
        f = fakeAmqp();
        svc = new DeadLetterService(f.amqp);
    });

    it("lần lỗi đầu: gửi lại vào chính queue với x-attempt = 2", async () => {
        await expect(svc.handleFailure(Q, { a: 1 }, undefined, "db down")).resolves.toBe("retried");
        expect(f.published[0]).toMatchObject({ exchange: "", key: Q, opts: { headers: { "x-attempt": 2 } } });
    });

    it("đủ số lần thử: chuyển vào <queue>.dlq kèm lý do", async () => {
        const raw = { properties: { headers: { "x-attempt": 3 } } };
        await expect(svc.handleFailure(Q, { a: 1 }, raw, "value too long")).resolves.toBe("dead-lettered");
        expect(f.published[0]).toMatchObject({
            key: `${Q}.dlq`,
            opts: { headers: { "x-original-queue": Q, "x-error": "value too long", "x-attempt": 3 } },
        });
        expect((await svc.stats([Q]))[0]).toMatchObject({ dlq: `${Q}.dlq`, messages: 1 });
    });

    it("tin lỗi hết lượt không quay vòng: 3 lần xử lý rồi dừng ở DLQ", async () => {
        let raw: any;
        const outcomes: string[] = [];
        for (let i = 0; i < 5; i++) {
            const r = await svc.handleFailure(Q, { a: 1 }, raw, "lỗi");
            outcomes.push(r);
            if (r === "dead-lettered") break;
            raw = { properties: { headers: f.published[f.published.length - 1].opts.headers } };
        }
        expect(outcomes).toEqual(["retried", "retried", "dead-lettered"]);
    });

    it("replay đưa tin từ DLQ về queue gốc, đếm lại từ lần 1", async () => {
        await svc.handleFailure(Q, { a: 1 }, { properties: { headers: { "x-attempt": 3 } } }, "x");
        f.published.length = 0;
        await expect(svc.replay(Q)).resolves.toEqual({ queue: Q, dlq: `${Q}.dlq`, replayed: 1 });
        expect(f.published[0]).toMatchObject({ key: Q, msg: { a: 1 }, opts: { headers: { "x-attempt": 1 } } });
        expect(f.amqp.channel.ack).toHaveBeenCalledTimes(1);
    });
});
