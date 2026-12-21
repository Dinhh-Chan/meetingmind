import {
    ReviewItemStatus,
    ReviewItemType,
} from "@module/review-item/common/constant";
import { WorkflowService } from "./workflow.service";

jest.mock("p-limit", () => ({
    __esModule: true,
    default: () => (fn: () => unknown) => fn(),
}));

/**
 * Duyệt đề xuất công việc: tạo task, đánh dấu đề xuất đã duyệt và ghi outbox
 * phải nằm trong cùng một giao dịch.
 */
describe("duyệt đề xuất: task và sự kiện outbox cùng một giao dịch", () => {
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();

    const setup = (emitFails = false) => {
        const tx = { commit: jest.fn(), rollback: jest.fn() };
        const service = Object.create(WorkflowService.prototype);
        Object.assign(service, {
            sequelize: { transaction: jest.fn().mockResolvedValue(tx) },
            reviewFor: jest.fn().mockResolvedValue({
                item: {
                    _id: "r1",
                    type: ReviewItemType.ACTION_ITEM,
                    status: ReviewItemStatus.PENDING,
                    payload: { title: "Gửi báo giá", assigneeId: "u2", deadline: tomorrow },
                },
                meeting: {
                    _id: "m1",
                    title: "Họp",
                    workspaceId: "w1",
                    projectId: "p1",
                    createdById: "u0",
                },
            }),
            userService: {
                getMany: jest.fn().mockResolvedValue([{ fullname: "Giang" }]),
            },
            actionItemService: {
                create: jest.fn().mockResolvedValue({
                    _id: "t1",
                    title: "Gửi báo giá",
                    assigneeId: "u2",
                    deadline: new Date(tomorrow),
                    priority: "medium",
                }),
            },
            outboxService: {
                emit: emitFails
                    ? jest.fn().mockRejectedValue(new Error("db down"))
                    : jest.fn().mockResolvedValue({}),
            },
            reviewItemService: {
                updateById: jest.fn().mockResolvedValue({ _id: "r1" }),
            },
            activityLogService: { record: jest.fn() },
            knowledgeIndexService: { indexActionItem: jest.fn() },
        });
        return { service, tx };
    };

    it("ghi cả ba bằng cùng một transaction rồi mới commit", async () => {
        const { service, tx } = setup();
        await service.approveReview("u1", "r1", {});

        expect(service.actionItemService.create.mock.calls[0][2]).toEqual({ transaction: tx });
        expect(service.outboxService.emit).toHaveBeenCalledWith(
            expect.objectContaining({
                eventType: "task.sync.requested",
                aggregateId: "t1",
                transaction: tx,
            }),
        );
        expect(service.reviewItemService.updateById.mock.calls[0][3]).toEqual({ transaction: tx });
        expect(tx.commit).toHaveBeenCalledTimes(1);
        expect(tx.rollback).not.toHaveBeenCalled();
        // Nhật ký chỉ ghi sau khi giao dịch đã commit.
        expect(service.activityLogService.record).toHaveBeenCalledTimes(1);
    });

    it("ghi outbox lỗi: rollback, không commit, không ghi nhật ký", async () => {
        const { service, tx } = setup(true);
        await expect(service.approveReview("u1", "r1", {})).rejects.toThrow("db down");

        expect(tx.rollback).toHaveBeenCalledTimes(1);
        expect(tx.commit).not.toHaveBeenCalled();
        expect(service.reviewItemService.updateById).not.toHaveBeenCalled();
        expect(service.activityLogService.record).not.toHaveBeenCalled();
    });
});
