// BaseService kéo theo p-limit (ESM) mà jest không dịch: thay bằng lớp rỗng.
jest.mock("@module/sync-job/services/sync-job.service", () => ({ SyncJobService: class {} }));

import { ApiError } from "@config/exception/api-error";
import { SyncJobStatus } from "@module/sync-job/common/constant";
import { SyncMonitorController } from "./sync-monitor.controller";

const job = (status: SyncJobStatus) => ({
    _id: "j1",
    workspaceId: "w1",
    status,
    idempotencyKey: "a1:push:telegram",
    payload: { actionItemId: "a1", task: { title: "Gửi báo giá" } },
    retryCount: 1,
});

function setup(status: SyncJobStatus | null, manager = true) {
    const syncJobService: any = {
        getById: jest.fn(async () => (status ? job(status) : null)),
        updateById: jest.fn(async () => ({})),
        getMany: jest.fn(async () => [job(SyncJobStatus.FAILED)]),
    };
    const access: any = {
        assertManager: jest.fn(async () => {
            if (!manager) throw ApiError.Forbidden("error-workspace-forbidden");
        }),
    };
    const amqp: any = { publish: jest.fn(async () => true) };
    const ctl = new SyncMonitorController(syncJobService, access, {} as any, amqp);
    return { ctl, syncJobService, amqp };
}

const statusOf = async (p: Promise<unknown>) => {
    try {
        await p;
        return 200;
    } catch (e) {
        return (e as ApiError).getStatus();
    }
};

describe("SyncMonitorController", () => {
    it("thử lại job FAILED: chuyển QUEUED và phát lại task.sync.requested", async () => {
        const { ctl, syncJobService, amqp } = setup(SyncJobStatus.FAILED);
        const res = await ctl.retry("Bearer t", "j1");
        expect(res.status).toBe(SyncJobStatus.QUEUED);
        expect(syncJobService.updateById).toHaveBeenCalledWith(null, "j1", { status: SyncJobStatus.QUEUED });
        expect(amqp.publish).toHaveBeenCalledWith(
            "meetingmind",
            "task.sync.requested",
            expect.objectContaining({ workspaceId: "w1", payload: expect.objectContaining({ actionItemId: "a1" }) }),
            { persistent: true },
        );
    });

    it.each([SyncJobStatus.SUCCEEDED, SyncJobStatus.RUNNING, SyncJobStatus.QUEUED])(
        "job %s không được thử lại: 409, không phát sự kiện",
        async (status) => {
            const { ctl, amqp } = setup(status);
            expect(await statusOf(ctl.retry("Bearer t", "j1"))).toBe(409);
            expect(amqp.publish).not.toHaveBeenCalled();
        },
    );

    it("job không tồn tại: 404", async () => {
        const { ctl } = setup(null);
        expect(await statusOf(ctl.retry("Bearer t", "nope"))).toBe(404);
    });

    it("không phải quản trị viên workspace: 403", async () => {
        const { ctl, amqp } = setup(SyncJobStatus.FAILED, false);
        expect(await statusOf(ctl.retry("Bearer t", "j1"))).toBe(403);
        expect(amqp.publish).not.toHaveBeenCalled();
    });

    it("lọc theo status sai giá trị: 400", async () => {
        const { ctl } = setup(SyncJobStatus.FAILED);
        expect(await statusOf(ctl.list("Bearer t", "w1", "done"))).toBe(400);
    });

    it("danh sách không lộ payload thô", async () => {
        const { ctl } = setup(SyncJobStatus.FAILED);
        const [row] = await ctl.list("Bearer t", "w1");
        expect(row).toMatchObject({ provider: "telegram", title: "Gửi báo giá", status: "failed" });
        expect(row).not.toHaveProperty("payload");
    });
});
