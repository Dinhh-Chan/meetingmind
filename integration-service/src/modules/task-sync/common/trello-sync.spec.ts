import { TaskUpdatedPayload } from "@module/messaging/common/constant";
import {
    cardUpdate,
    changesFromCard,
    collectCardChanges,
    deadlineFromDue,
    localDay,
    matchStatusLists,
    patchDescription,
    statusOfList,
    TrelloAction,
} from "./trello-sync";

const LISTS = {
    todo: "l-todo",
    in_progress: "l-doing",
    blocked: "l-blocked",
    done: "l-done",
};

const payload = (
    task: Partial<TaskUpdatedPayload["task"]> = {},
    extra: Partial<TaskUpdatedPayload> = {},
): TaskUpdatedPayload => ({
    actionItemId: "task-1",
    changedAt: "2026-12-08T10:00:00.000Z",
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

const DESC = [
    "Mô tả do AI viết",
    "",
    "**Người thực hiện:** Chưa giao",
    "**Hạn:** 20/12/2026",
    "**Ưu tiên:** Cao",
    "**Cuộc họp:** Họp tuần",
    "",
    "Ghi chú người dùng thêm trên Trello",
    "---",
    "MeetingMind #task-1",
].join("\n");

describe("matchStatusLists", () => {
    it("list nhận thẻ là todo, các cột khác tìm theo tên không phân biệt hoa thường", () => {
        expect(
            matchStatusLists(
                [
                    { id: "intake", name: "Việc từ cuộc họp" },
                    { id: "a", name: "  đang LÀM " },
                    { id: "b", name: "Done" },
                    { id: "c", name: "Ý tưởng" },
                ],
                "intake",
            ),
        ).toEqual({ todo: "intake", in_progress: "a", done: "b" });
    });

    it("không lấy list nhận thẻ làm cột khác dù trùng tên", () => {
        expect(
            matchStatusLists([{ id: "intake", name: "Done" }], "intake"),
        ).toEqual({ todo: "intake" });
    });
});

describe("statusOfList", () => {
    it("list riêng của nhóm thì không ra trạng thái", () => {
        expect(statusOfList(LISTS, "l-done")).toBe("done");
        expect(statusOfList(LISTS, "khac")).toBeUndefined();
        expect(statusOfList(LISTS, undefined)).toBeUndefined();
    });
});

describe("ngày hạn", () => {
    it("lấy ngày theo giờ Việt Nam", () => {
        // 23:00 UTC ngày 19 là 6 giờ sáng ngày 20 ở Việt Nam.
        expect(localDay("2026-12-19T23:00:00.000Z")).toBe("2026-12-20");
        expect(deadlineFromDue("2026-12-19T23:00:00.000Z")).toBe(
            "2026-12-20T00:00:00.000Z",
        );
    });

    it("bỏ hạn hoặc hạn sai thì null", () => {
        expect(deadlineFromDue(null)).toBeNull();
        expect(deadlineFromDue("không phải ngày")).toBeNull();
    });
});

describe("patchDescription", () => {
    it("chỉ thay các dòng thông tin, giữ phần người dùng viết", () => {
        const out = patchDescription(
            DESC,
            payload({ deadline: "2026-12-25T00:00:00.000Z", priority: "low" })
                .task,
        );
        expect(out).toContain("**Người thực hiện:** Minh");
        expect(out).toContain("**Hạn:** 25/12/2026");
        expect(out).toContain("**Ưu tiên:** Thấp");
        expect(out).toContain("Ghi chú người dùng thêm trên Trello");
        expect(out).toContain("MeetingMind #task-1");
    });

    it("mô tả không có dòng thông tin thì giữ nguyên", () => {
        expect(patchDescription("tự viết", payload().task)).toBe("tự viết");
    });
});

describe("cardUpdate", () => {
    const card = {
        id: "card-1",
        name: "Viết báo cáo",
        desc: patchDescription(DESC, payload().task),
        due: "2026-12-20T00:00:00.000Z",
        idList: "l-todo",
    };

    it("thẻ đã khớp thì không gửi gì", () => {
        expect(cardUpdate(card, payload(), LISTS)).toEqual({});
    });

    it("đổi trạng thái thì kéo thẻ sang cột tương ứng", () => {
        expect(cardUpdate(card, payload({ status: "done" }), LISTS)).toEqual({
            idList: "l-done",
            pos: "top",
        });
    });

    it("đổi tên, hạn; bỏ hạn", () => {
        expect(
            cardUpdate(
                card,
                payload({ title: "Mới", deadline: "2026-12-22T00:00:00.000Z" }),
                LISTS,
            ),
        ).toMatchObject({
            name: "Mới",
            due: "2026-12-22T00:00:00.000Z",
        });
        expect(
            cardUpdate(card, payload({ deadline: null }), LISTS),
        ).toMatchObject({ due: null });
    });

    it("trạng thái chưa có cột thì không kéo", () => {
        expect(
            cardUpdate(card, payload({ status: "blocked" }), {
                todo: "l-todo",
            }),
        ).toEqual({});
    });

    it("task bị xoá thì lưu trữ thẻ", () => {
        expect(cardUpdate(card, payload({}, { deleted: true }), LISTS)).toEqual(
            { closed: true },
        );
        expect(
            cardUpdate(
                { ...card, closed: true },
                payload({}, { deleted: true }),
                LISTS,
            ),
        ).toEqual({});
    });
});

const action = (
    id: string,
    date: string,
    cardId: string,
    old: Record<string, unknown>,
    who = "Minh",
): TrelloAction => ({
    id,
    type: "updateCard",
    date,
    data: { card: { id: cardId }, old },
    memberCreator: { fullName: who },
});

describe("collectCardChanges", () => {
    it("gom theo thẻ, lấy mốc và người sửa mới nhất, bỏ trường không theo dõi", () => {
        const cards = collectCardChanges([
            action(
                "a1",
                "2026-12-08T10:00:00.000Z",
                "c1",
                { idList: "x" },
                "An",
            ),
            action(
                "a2",
                "2026-12-08T10:05:00.000Z",
                "c1",
                { due: null },
                "Bình",
            ),
            action("a3", "2026-12-08T10:06:00.000Z", "c2", { pos: 1 }),
            action("a4", "2026-12-08T10:07:00.000Z", "c3", { name: "cũ" }),
        ]);
        expect([...cards.keys()]).toEqual(["c1", "c3"]);
        expect(cards.get("c1")).toEqual({
            fields: new Set(["idList", "due"]),
            changedAt: "2026-12-08T10:05:00.000Z",
            actor: "Bình",
        });
    });
});

describe("changesFromCard", () => {
    const card = {
        id: "c1",
        name: " Tên mới ",
        due: "2026-12-19T23:00:00.000Z",
        idList: "l-done",
        dueComplete: false,
    };

    it("chỉ lấy các trường đã đổi, giá trị hiện tại của thẻ", () => {
        expect(changesFromCard(card, new Set(["idList"]), LISTS)).toEqual({
            status: "done",
        });
        expect(changesFromCard(card, new Set(["name", "due"]), LISTS)).toEqual({
            title: "Tên mới",
            deadline: "2026-12-20T00:00:00.000Z",
        });
    });

    it("kéo sang list riêng thì không đổi trạng thái", () => {
        expect(
            changesFromCard(
                { ...card, idList: "khac" },
                new Set(["idList"]),
                LISTS,
            ),
        ).toEqual({});
    });

    it("tích hoàn thành ở ngày hạn thì coi như xong", () => {
        expect(
            changesFromCard(
                { ...card, dueComplete: true },
                new Set(["dueComplete"]),
                LISTS,
            ),
        ).toEqual({ status: "done" });
        expect(changesFromCard(card, new Set(["dueComplete"]), LISTS)).toEqual(
            {},
        );
    });
});
