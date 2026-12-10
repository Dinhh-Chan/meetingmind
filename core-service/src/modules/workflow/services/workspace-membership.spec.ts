import {
    WorkspaceMemberRole,
    WorkspaceMemberStatus,
} from "@module/workspace-member/common/constant";
import { WorkflowService } from "./workflow.service";

jest.mock("p-limit", () => ({
    __esModule: true,
    default: () => (fn: () => unknown) => fn(),
}));

type Row = Record<string, any>;

/** Kho giả trong bộ nhớ, đủ cho getOne / getMany / create / updateById / deleteById. */
function store(rows: Row[]) {
    const match = (row: Row, filter: Row) =>
        Object.entries(filter).every(([k, v]) => {
            if (v && typeof v === "object" && "$in" in v)
                return v.$in.includes(row[k]);
            if (v && typeof v === "object" && "$ne" in v)
                return row[k] !== v.$ne;
            if (v === null) return row[k] == null;
            return row[k] === v;
        });
    let seq = 0;
    return {
        rows,
        getOne: jest.fn(
            async (_: unknown, f: Row) => rows.find((r) => match(r, f)) ?? null,
        ),
        getMany: jest.fn(async (_: unknown, f: Row) =>
            rows.filter((r) => match(r, f)),
        ),
        getById: jest.fn(
            async (_: unknown, id: string) =>
                rows.find((r) => r._id === id) ?? null,
        ),
        create: jest.fn(async (_: unknown, doc: Row) => {
            const row = { _id: `new${++seq}`, ...doc };
            rows.push(row);
            return row;
        }),
        updateById: jest.fn(async (_: unknown, id: string, patch: Row) => {
            const row = rows.find((r) => r._id === id)!;
            Object.assign(row, patch);
            return row;
        }),
        deleteById: jest.fn(async (_: unknown, id: string) => {
            rows.splice(
                rows.findIndex((r) => r._id === id),
                1,
            );
        }),
    };
}

function setup() {
    const users = store([
        {
            _id: "owner",
            username: "owner",
            fullname: "Chủ",
            email: "owner@x.vn",
        },
        { _id: "my", username: "my", fullname: "My", email: "my@x.vn" },
    ]);
    const workspaces = store([
        { _id: "ws1", name: "Công ty A", deletedAt: null },
        { _id: "ws2", name: "Riêng của My", deletedAt: null },
    ]);
    const members = store([
        {
            _id: "m1",
            workspaceId: "ws1",
            userId: "owner",
            role: WorkspaceMemberRole.OWNER,
            status: WorkspaceMemberStatus.ACTIVE,
        },
        {
            _id: "m2",
            workspaceId: "ws2",
            userId: "my",
            role: WorkspaceMemberRole.OWNER,
            status: WorkspaceMemberStatus.ACTIVE,
        },
    ]);
    const invitationService = {
        sendInvite: jest.fn(async () => ({ invited: true, mailed: true })),
    };
    const permissionService = {
        assert: jest.fn(async (userId: string, workspaceId: string) => {
            const m = members.rows.find(
                (r) =>
                    r.userId === userId &&
                    r.workspaceId === workspaceId &&
                    r.status === WorkspaceMemberStatus.ACTIVE,
            );
            if (!m || m.role !== WorkspaceMemberRole.OWNER)
                throw new Error("error-forbidden");
        }),
    };
    const service = Object.create(WorkflowService.prototype) as WorkflowService;
    Object.assign(service, {
        userService: users,
        workspaceService: workspaces,
        workspaceMemberService: members,
        invitationService,
        permissionService,
        projectService: store([]),
        projectMemberService: store([]),
        activityLogService: { record: jest.fn() },
    });
    return { service, members, workspaces, invitationService };
}

describe("Thành viên workspace: mời, nhận lời, rời, xoá", () => {
    it("mời người đã có tài khoản thì chỉ tạo lời mời, chưa thành thành viên", async () => {
        const { service, members, invitationService } = setup();
        const res = await service.inviteMember(
            "owner",
            "ws1",
            "my@x.vn",
            WorkspaceMemberRole.MEMBER,
        );
        expect(res).toMatchObject({ invited: true, pending: true });
        const row = members.rows.find(
            (r) => r.workspaceId === "ws1" && r.userId === "my",
        );
        expect(row).toMatchObject({
            status: WorkspaceMemberStatus.INVITED,
            invitedById: "owner",
        });
        expect(invitationService.sendInvite).toHaveBeenCalledWith(
            "owner",
            "ws1",
            "my@x.vn",
            WorkspaceMemberRole.MEMBER,
            true,
        );
    });

    it("đã là thành viên thì báo lỗi, không mời lại", async () => {
        const { service } = setup();
        await service.inviteMember(
            "owner",
            "ws1",
            "my@x.vn",
            WorkspaceMemberRole.MEMBER,
        );
        await service.respondInvitation("my", "ws1", true);
        await expect(
            service.inviteMember(
                "owner",
                "ws1",
                "my@x.vn",
                WorkspaceMemberRole.MEMBER,
            ),
        ).rejects.toThrow();
    });

    it("chấp nhận lời mời thì thành thành viên active", async () => {
        const { service, members } = setup();
        await service.inviteMember(
            "owner",
            "ws1",
            "my@x.vn",
            WorkspaceMemberRole.VIEWER,
        );
        expect(await service.listMyInvitations("my")).toEqual([
            expect.objectContaining({
                workspaceId: "ws1",
                workspaceName: "Công ty A",
                role: "VIEWER",
                inviterName: "Chủ",
            }),
        ]);
        await service.respondInvitation("my", "ws1", true);
        expect(
            members.rows.find(
                (r) => r.workspaceId === "ws1" && r.userId === "my",
            )?.status,
        ).toBe(WorkspaceMemberStatus.ACTIVE);
        expect(await service.listMyInvitations("my")).toEqual([]);
    });

    it("từ chối lời mời thì xoá lời mời", async () => {
        const { service, members } = setup();
        await service.inviteMember(
            "owner",
            "ws1",
            "my@x.vn",
            WorkspaceMemberRole.MEMBER,
        );
        await service.respondInvitation("my", "ws1", false);
        expect(
            members.rows.find(
                (r) => r.workspaceId === "ws1" && r.userId === "my",
            ),
        ).toBeUndefined();
        await expect(
            service.respondInvitation("my", "ws1", true),
        ).rejects.toThrow();
    });

    it("rời workspace được, trừ Owner và trừ workspace cuối cùng", async () => {
        const { service, members } = setup();
        await service.inviteMember(
            "owner",
            "ws1",
            "my@x.vn",
            WorkspaceMemberRole.MEMBER,
        );
        await service.respondInvitation("my", "ws1", true);
        await expect(service.leaveWorkspace("owner", "ws1")).rejects.toThrow();
        await service.leaveWorkspace("my", "ws1");
        expect(
            members.rows.find(
                (r) => r.workspaceId === "ws1" && r.userId === "my",
            ),
        ).toBeUndefined();
    });

    it("xoá workspace: chỉ Owner, phải gõ đúng tên, không xoá workspace cuối cùng", async () => {
        const { service, workspaces } = setup();
        // Owner chỉ có ws1 → không cho xoá workspace duy nhất.
        await expect(
            service.deleteWorkspace("owner", "ws1", "Công ty A"),
        ).rejects.toThrow();
        // My là Owner ws2 và đã nhận lời vào ws1.
        await service.inviteMember(
            "owner",
            "ws1",
            "my@x.vn",
            WorkspaceMemberRole.MEMBER,
        );
        await service.respondInvitation("my", "ws1", true);
        await expect(
            service.deleteWorkspace("my", "ws1", "Công ty A"),
        ).rejects.toThrow(); // không phải Owner
        await expect(
            service.deleteWorkspace("my", "ws2", "sai tên"),
        ).rejects.toThrow();
        await service.deleteWorkspace("my", "ws2", "Riêng của My");
        expect(
            workspaces.rows.find((w) => w._id === "ws2")?.deletedAt,
        ).toBeInstanceOf(Date);
    });
});
