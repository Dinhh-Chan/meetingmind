/* eslint-disable max-classes-per-file -- test cần nhiều lớp giả */
import { ExternalSyncStatus } from "@module/external-task-link/common/constant";
import { IntegrationProvider } from "@module/integration/common/constant";
import {
    EventType,
    MEETINGMIND_EXCHANGE,
    TaskUpdatedPayload,
} from "@module/messaging/common/constant";
import { Logger } from "@nestjs/common";
import {
    buildTaskSyncConfig,
    DEFAULT_TRELLO_LIST_NAME,
} from "../common/config";
import { HttpRequestOptions, HttpResponse } from "./http-client.service";
import { IntegrationRegistryService } from "./integration-registry.service";
import { TrelloClient } from "./trello.client";
import { TrelloTwoWayService } from "./trello-two-way.service";

// Service Sequelize chỉ dùng làm token DI: thay bằng lớp rỗng (xem task-sync.service.spec.ts).
jest.mock("@module/integration/services/integration.service", () => ({
    IntegrationService: class {},
}));
jest.mock(
    "@module/external-task-link/services/external-task-link.service",
    () => ({
        ExternalTaskLinkService: class {},
    }),
);

const KEY = "key-SECRET1";
const TOKEN = "token-SECRET2";
const BOARD = "board-1";

type Card = {
    id: string;
    name: string;
    desc: string;
    due: string | null;
    dueComplete: boolean;
    idList: string;
    closed: boolean;
};
type Action = {
    id: string;
    type: string;
    date: string;
    data: any;
    memberCreator: { fullName: string };
};

/** Board Trello giả ở tầng HttpClient: list, thẻ, nhật ký hoạt động. */
class FakeTrello {
    lists = [{ id: "intake", name: DEFAULT_TRELLO_LIST_NAME }];
    cards: Card[] = [];
    actions: Action[] = [];
    puts: Array<{ id: string; body: any }> = [];
    failPut: number | null = null;
    private seq = 0;
    private clock = Date.parse("2026-12-08T10:00:00.000Z");

    tick() {
        this.clock += 1000;
        return new Date(this.clock).toISOString();
    }

    /** Người dùng sửa thẻ trên Trello. */
    userEdit(cardId: string, change: Partial<Card>, who = "Minh") {
        const card = this.cards.find((c) => c.id === cardId);
        const old = Object.fromEntries(
            Object.keys(change).map((k) => [k, card[k]]),
        );
        Object.assign(card, change);
        this.actions.push({
            id: `act-${++this.seq}`,
            type: "updateCard",
            date: this.tick(),
            data: { card: { id: cardId }, old },
            memberCreator: { fullName: who },
        });
    }

    request = jest.fn(
        async (
            url: string,
            opts: HttpRequestOptions = {},
        ): Promise<HttpResponse> => {
            expect(opts.query).toMatchObject({ key: KEY, token: TOKEN });
            const path = new URL(url).pathname.replace(/^\/1/, "");
            const method = opts.method ?? "GET";
            const body = opts.body as any;
            const ok = (data: unknown) => ({ status: 200, ok: true, data });
            if (method === "GET" && path === `/boards/${BOARD}/lists`)
                return ok(this.lists);
            if (method === "POST" && path === "/lists") {
                const list = { id: `list-${body.name}`, name: body.name };
                this.lists.push(list);
                return ok(list);
            }
            if (method === "GET" && path === `/boards/${BOARD}/actions`) {
                const since = opts.query.since as string | undefined;
                const from = since
                    ? this.actions.findIndex((a) => a.id === since) + 1
                    : 0;
                const newestFirst = this.actions.slice(from).reverse();
                return ok(newestFirst.slice(0, Number(opts.query.limit)));
            }
            const cardMatch = path.match(/^\/cards\/([^/]+)$/);
            if (cardMatch) {
                const card = this.cards.find((c) => c.id === cardMatch[1]);
                if (!card)
                    return {
                        status: 404,
                        ok: false,
                        data: "The requested resource was not found.",
                    };
                if (method === "GET") return ok({ ...card });
                if (method === "PUT") {
                    if (this.failPut)
                        return {
                            status: this.failPut,
                            ok: false,
                            data: `invalid value for idList ${TOKEN}`,
                        };
                    this.puts.push({ id: card.id, body });
                    const old = Object.fromEntries(
                        Object.keys(body).map((k) => [k, card[k]]),
                    );
                    Object.assign(card, body);
                    // Trello ghi cả lần sửa của chính MeetingMind (cùng tài khoản token).
                    this.actions.push({
                        id: `act-${++this.seq}`,
                        type: "updateCard",
                        date: this.tick(),
                        data: { card: { id: card.id }, old },
                        memberCreator: { fullName: "MeetingMind" },
                    });
                    return ok({ ...card });
                }
            }
            throw new Error(`Chưa giả lập ${method} ${path}`);
        },
    );
}

function setup() {
    jest.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const config = buildTaskSyncConfig(
        { apiKey: KEY, token: TOKEN, boardId: BOARD, pollSeconds: 0 },
        {},
    );
    const trelloApi = new FakeTrello();
    trelloApi.cards.push({
        id: "card-1",
        name: "Viết báo cáo",
        desc: "**Người thực hiện:** Minh\n**Hạn:** 20/12/2026\n**Ưu tiên:** Cao\n\n---\nMeetingMind #task-1",
        due: "2026-12-20T00:00:00.000Z",
        dueComplete: false,
        idList: "intake",
        closed: false,
    });
    trelloApi.cards.push({
        ...trelloApi.cards[0],
        id: "card-x",
        desc: "thẻ người dùng tự tạo",
    });

    const integration = { _id: "int-1", config: {} as Record<string, any> };
    const registry = {
        isConfigured: (p: IntegrationProvider) =>
            p === IntegrationProvider.TRELLO,
        get: jest.fn(async () => structuredClone(integration)),
        updateConfig: jest.fn(
            async (_p: IntegrationProvider, patch: Record<string, any>) => {
                integration.config = { ...integration.config, ...patch };
                return structuredClone(integration);
            },
        ),
    } as unknown as IntegrationRegistryService;

    const linkRows = [
        {
            _id: "link-1",
            workspaceId: "ws-1",
            integrationId: "int-1",
            actionItemId: "task-1",
            provider: IntegrationProvider.TRELLO,
            externalId: "card-1",
            syncStatus: ExternalSyncStatus.SYNCED,
            lastError: null as string | null,
        },
    ];
    const links = {
        getOne: jest.fn(async (_u: unknown, cond: Record<string, any>) => {
            const row = linkRows.find((r) =>
                Object.entries(cond).every(([k, v]) => r[k] === v),
            );
            return row ? { ...row } : null;
        }),
        updateById: jest.fn(
            async (_u: unknown, id: string, patch: Record<string, any>) => {
                const row = linkRows.find((r) => r._id === id);
                Object.assign(row, patch);
                return { ...row };
            },
        ),
    };
    const amqp = { publish: jest.fn(async () => true) };
    const trello = new TrelloClient(
        { request: trelloApi.request } as any,
        config,
    );
    const service = new TrelloTwoWayService(
        config,
        registry,
        links as any,
        trello,
        amqp as any,
    );
    return { service, trelloApi, integration, linkRows, amqp };
}

const update = (
    task: Partial<TaskUpdatedPayload["task"]> = {},
    extra: Partial<TaskUpdatedPayload> = {},
): TaskUpdatedPayload => ({
    actionItemId: "task-1",
    changedAt: "2026-12-08T09:00:00.000Z",
    task: {
        title: "Viết báo cáo",
        status: "todo",
        deadline: "2026-12-20T00:00:00.000Z",
        assigneeName: "Minh",
        priority: "high",
        ...task,
    },
    ...extra,
});

describe("MeetingMind → Trello", () => {
    afterEach(() => jest.restoreAllMocks());

    it("đổi trạng thái thì tạo các cột còn thiếu rồi kéo thẻ sang cột đó", async () => {
        const { service, trelloApi } = setup();
        await expect(
            service.pushUpdate(update({ status: "done" })),
        ).resolves.toBe("updated");
        expect(trelloApi.lists.map((l) => l.name)).toEqual([
            DEFAULT_TRELLO_LIST_NAME,
            "In Progress",
            "Blocked",
            "Done",
        ]);
        expect(trelloApi.cards[0].idList).toBe("list-Done");
    });

    it("dùng lại list sẵn có trùng tên thay vì tạo mới", async () => {
        const { service, trelloApi } = setup();
        trelloApi.lists.push({ id: "my-done", name: "Hoàn thành" });
        await service.pushUpdate(update({ status: "done" }));
        expect(trelloApi.cards[0].idList).toBe("my-done");
        expect(trelloApi.lists.filter((l) => l.name === "Done")).toHaveLength(
            0,
        );
    });

    it("đổi tên, hạn, người làm thì sửa thẻ và các dòng thông tin trong mô tả", async () => {
        const { service, trelloApi } = setup();
        await service.pushUpdate(
            update({
                title: "Báo cáo quý",
                deadline: "2026-12-25T00:00:00.000Z",
                assigneeName: "Lan",
            }),
        );
        const card = trelloApi.cards[0];
        expect(card.name).toBe("Báo cáo quý");
        expect(card.due).toBe("2026-12-25T00:00:00.000Z");
        expect(card.desc).toContain("**Người thực hiện:** Lan");
        expect(card.desc).toContain("**Hạn:** 25/12/2026");
        expect(card.desc).toContain("MeetingMind #task-1");
    });

    it("thẻ đã khớp thì không gọi PUT", async () => {
        const { service, trelloApi } = setup();
        await expect(service.pushUpdate(update())).resolves.toBe("unchanged");
        expect(trelloApi.puts).toHaveLength(0);
    });

    it("task không có thẻ thì bỏ qua", async () => {
        const { service, trelloApi } = setup();
        await expect(
            service.pushUpdate(update({}, { actionItemId: "task-khac" })),
        ).resolves.toBe("skipped");
        expect(trelloApi.request).not.toHaveBeenCalled();
    });

    it("task bị xoá thì lưu trữ thẻ", async () => {
        const { service, trelloApi } = setup();
        await service.pushUpdate(update({}, { deleted: true }));
        expect(trelloApi.cards[0].closed).toBe(true);
    });

    it("Trello báo lỗi thì ghi lỗi vào liên kết (đã che token), không ném ra", async () => {
        const { service, trelloApi, linkRows } = setup();
        trelloApi.failPut = 400;
        await expect(
            service.pushUpdate(update({ status: "done" })),
        ).resolves.toBe("failed");
        expect(linkRows[0].lastError).toContain("400");
        expect(linkRows[0].lastError).not.toContain(TOKEN);
    });
});

describe("Trello → MeetingMind", () => {
    afterEach(() => jest.restoreAllMocks());

    it("lượt đầu chỉ đặt mốc, không phát lại lịch sử cũ", async () => {
        const { service, trelloApi, integration, amqp } = setup();
        trelloApi.userEdit("card-1", { name: "Sửa từ hôm qua" });
        await expect(service.poll()).resolves.toBe(0);
        expect(integration.config).toMatchObject({
            pollBoardId: BOARD,
            pollCursor: "act-1",
        });
        expect(amqp.publish).not.toHaveBeenCalled();
    });

    it("kéo thẻ sang Done và đổi hạn thì báo Core, bỏ qua thẻ không liên kết", async () => {
        const { service, trelloApi, integration, amqp } = setup();
        await service.poll();
        await service.pushUpdate(update({ status: "in_progress" })); // tạo cột, kéo thẻ (tiếng vọng)
        trelloApi.userEdit("card-1", { idList: "list-Done" }, "An");
        trelloApi.userEdit("card-1", { due: "2026-12-26T01:00:00.000Z" }, "An");
        trelloApi.userEdit("card-x", { idList: "list-Done" });

        await expect(service.poll()).resolves.toBe(1);
        expect(amqp.publish).toHaveBeenCalledTimes(1);
        const [exchange, routingKey, envelope] = amqp.publish.mock
            .calls[0] as any[];
        expect(exchange).toBe(MEETINGMIND_EXCHANGE);
        expect(routingKey).toBe(EventType.TASK_EXTERNAL_CHANGED);
        expect(envelope).toMatchObject({
            workspaceId: "ws-1",
            payload: {
                actionItemId: "task-1",
                provider: "trello",
                actor: "An",
                changedAt: trelloApi.actions.at(-2).date,
                changes: {
                    status: "done",
                    deadline: "2026-12-26T00:00:00.000Z",
                },
            },
        });
        expect(integration.config.pollCursor).toBe(trelloApi.actions.at(-1).id);

        // Không có gì mới: không gửi lại.
        amqp.publish.mockClear();
        await expect(service.poll()).resolves.toBe(0);
        expect(amqp.publish).not.toHaveBeenCalled();
    });

    it("tiếng vọng của chính lần sửa thẻ gửi đúng giá trị task đang có (Core sẽ bỏ qua)", async () => {
        const { service, amqp } = setup();
        await service.poll();
        await service.pushUpdate(update({ status: "blocked" }));
        await service.poll();
        const [, , envelope] = amqp.publish.mock.calls[0] as any[];
        expect(envelope.payload.changes).toEqual({ status: "blocked" });
    });

    it("lỗi giữa chừng thì không dời mốc", async () => {
        const { service, trelloApi, integration, amqp } = setup();
        await service.poll();
        const cursor = integration.config.pollCursor;
        trelloApi.userEdit("card-1", { name: "Tên mới" });
        amqp.publish.mockRejectedValueOnce(new Error("RabbitMQ mất kết nối"));
        await expect(service.poll()).rejects.toThrow("RabbitMQ");
        expect(integration.config.pollCursor).toBe(cursor);
        await expect(service.poll()).resolves.toBe(1);
    });
});
