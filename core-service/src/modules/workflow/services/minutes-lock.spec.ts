import { MinutesVersionStatus } from "@module/minutes-version/common/constant";
import { WorkflowService } from "./workflow.service";

jest.mock("p-limit", () => ({
    __esModule: true,
    default: () => (fn: () => unknown) => fn(),
}));

/** Gửi duyệt rồi thì khoá sửa; không duyệt (về nháp) thì sửa lại được. */
describe("khoá sửa biên bản khi chờ duyệt", () => {
    const setup = (status: MinutesVersionStatus) => {
        const version = { _id: "v1", versionNo: 1, status };
        const view = { approved: undefined, records: [] };
        const service = Object.create(WorkflowService.prototype);
        Object.assign(service, {
            meetingFor: jest.fn().mockResolvedValue({
                _id: "m1",
                title: "Họp",
                workspaceId: "w1",
            }),
            minutesFor: jest
                .fn()
                .mockResolvedValue({ view, record: { mine: true }, version }),
            activityLogService: { record: jest.fn() },
            minutesVersionService: {
                updateById: jest.fn().mockResolvedValue(version),
            },
        });
        return service;
    };

    it("đang chờ duyệt: từ chối, không ghi gì", async () => {
        const service = setup(MinutesVersionStatus.PENDING_APPROVAL);
        await expect(
            service.updateMinutes("u1", "m1", { summary: "mới" }),
        ).rejects.toMatchObject({
            code: "error-minutes-pending-approval",
        });
        expect(service.minutesVersionService.updateById).not.toHaveBeenCalled();
        expect(service.activityLogService.record).not.toHaveBeenCalled();
    });

    it("bản nháp: sửa được", async () => {
        const service = setup(MinutesVersionStatus.DRAFT);
        await service.updateMinutes("u1", "m1", { summary: " mới " });
        expect(service.minutesVersionService.updateById).toHaveBeenCalledWith(
            null,
            "v1",
            { summary: "mới" },
        );
    });
});
