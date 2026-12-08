import { ActionItemStatus } from "@module/action-item/common/constant";
import {
    describeExternalChange,
    externalPatch,
    isStale,
    TaskState,
} from "./external-change";

const task = (over: Partial<TaskState> = {}): TaskState => ({
    title: "Viết báo cáo",
    status: ActionItemStatus.TODO,
    deadline: new Date("2026-12-20T00:00:00.000Z"),
    updatedAt: new Date("2026-12-08T10:00:00.000Z"),
    ...over,
});

describe("isStale", () => {
    it("bỏ thay đổi bên ngoài cũ hơn lần sửa trong MeetingMind", () => {
        expect(isStale(task(), "2026-12-08T09:59:59.000Z")).toBe(true);
    });

    it("nhận thay đổi bên ngoài mới hơn", () => {
        expect(isStale(task(), "2026-12-08T10:00:01.000Z")).toBe(false);
    });

    it("task chưa có updatedAt thì không coi là cũ", () => {
        expect(
            isStale(task({ updatedAt: undefined }), "2026-12-08T10:00:00.000Z"),
        ).toBe(false);
    });
});

describe("externalPatch", () => {
    it("trùng giá trị hiện có (tiếng vọng của lần cập nhật thẻ) thì không ghi gì", () => {
        expect(
            externalPatch(task(), {
                title: "  Viết báo cáo ",
                status: "todo",
                deadline: "2026-12-20T00:00:00.000Z",
            }),
        ).toBeNull();
    });

    it("kéo thẻ sang cột khác thì đổi trạng thái", () => {
        expect(externalPatch(task(), { status: "done" })).toEqual({
            status: ActionItemStatus.DONE,
        });
    });

    it("bỏ trạng thái lạ", () => {
        expect(externalPatch(task(), { status: "archived" })).toBeNull();
    });

    it("đổi hạn thì chốt ngày, bỏ cờ cần xác nhận", () => {
        expect(
            externalPatch(task(), { deadline: "2026-12-25T00:00:00.000Z" }),
        ).toEqual({
            deadline: new Date("2026-12-25T00:00:00.000Z"),
            deadlineNeedsConfirm: false,
        });
    });

    it("xoá hạn trên thẻ thì bỏ hạn", () => {
        expect(externalPatch(task(), { deadline: null })).toEqual({
            deadline: null,
        });
    });

    it("cùng ngày khác giờ thì không đổi", () => {
        expect(
            externalPatch(task(), { deadline: "2026-12-20T00:00:00.000Z" }),
        ).toBeNull();
    });

    it("bỏ hạn sai định dạng và tên rỗng", () => {
        expect(
            externalPatch(task(), {
                deadline: "không phải ngày",
                title: "   ",
            }),
        ).toBeNull();
    });

    it("cắt tên quá dài cho vừa cột", () => {
        expect(
            externalPatch(task(), { title: "x".repeat(300) })?.title,
        ).toHaveLength(255);
    });
});

describe("describeExternalChange", () => {
    it("ghi trạng thái, hạn và người sửa", () => {
        expect(
            describeExternalChange(
                "Viết báo cáo",
                {
                    status: ActionItemStatus.DONE,
                    deadline: new Date("2026-12-25T00:00:00.000Z"),
                },
                "Minh",
            ),
        ).toBe(
            "Viết báo cáo: trạng thái → Done; hạn → 25/12/2026 (Trello, Minh)",
        );
    });

    it("bỏ hạn, không rõ người sửa", () => {
        expect(describeExternalChange("A", { deadline: null })).toBe(
            "A: bỏ hạn (Trello)",
        );
    });
});
