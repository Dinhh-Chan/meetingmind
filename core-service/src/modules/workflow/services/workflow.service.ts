import { ApiError } from "@config/exception/api-error";
import { ActionItemCommentService } from "@module/action-item-comment/services/action-item-comment.service";
import {
    ActionItemPriority,
    ActionItemSource,
    ActionItemStatus,
} from "@module/action-item/common/constant";
import { ActionItem } from "@module/action-item/entities/action-item.entity";
import { ActionItemService } from "@module/action-item/services/action-item.service";
import { AgendaItemService } from "@module/agenda-item/services/agenda-item.service";
import { MeetingAccessRole } from "@module/meeting-access/common/constant";
import { MeetingAccessService } from "@module/meeting-access/services/meeting-access.service";
import { DecisionSource, DecisionStatus } from "@module/decision/common/constant";
import { DecisionService } from "@module/decision/services/decision.service";
import {
    KnowledgeIndexService,
    reviewExtraOf,
} from "@module/knowledge/services/knowledge-index.service";
import { MeetingMinutesService } from "@module/meeting-minutes/services/meeting-minutes.service";
import { MeetingParticipantRole } from "@module/meeting-participant/common/constant";
import { MeetingParticipantService } from "@module/meeting-participant/services/meeting-participant.service";
import {
    MeetingAccessScope,
    MeetingSourceType,
    MeetingStatus,
} from "@module/meeting/common/constant";
import { Meeting } from "@module/meeting/entities/meeting.entity";
import { MeetingService } from "@module/meeting/services/meeting.service";
import { MinutesVersionStatus } from "@module/minutes-version/common/constant";
import { MinutesVersionService } from "@module/minutes-version/services/minutes-version.service";
import { NoteType, NoteVisibility } from "@module/note/common/constant";
import { NoteService } from "@module/note/services/note.service";
import { Permission } from "@module/permission/common/constant";
import { PermissionService } from "@module/permission/services/permission.service";
import { ReviewBatchService } from "@module/review-batch/services/review-batch.service";
import {
    ReviewItemStatus,
    ReviewItemType,
} from "@module/review-item/common/constant";
import { ReviewItemService } from "@module/review-item/services/review-item.service";
import { InvitationService } from "@module/invitation/invitation.service";
import {
    ProjectDiscipline,
    ProjectMemberRole,
} from "@module/project-member/common/constant";
import { ProjectMemberService } from "@module/project-member/services/project-member.service";
import { ProjectService } from "@module/project/services/project.service";
import { MeetingProcessingService } from "@module/meeting-processing/services/meeting-processing.service";
import { MeetingRecordService } from "@module/meeting-record/meeting-record.service";
import { ClarificationStatus } from "@module/clarification-request/common/constant";
import { ActivityType } from "@module/activity-log/common/constant";
import { ActivityLogService } from "@module/activity-log/services/activity-log.service";
import { MinutesTemplateService } from "@module/minutes-template/services/minutes-template.service";
import { MinioService } from "@module/minio/minio.service";
import { ProjectStatus } from "@module/project/common/constant";
import { WorkspaceService } from "@module/workspace/services/workspace.service";
import { ProcessingJobType } from "@module/processing-job/common/constant";
import { ProcessingJobService } from "@module/processing-job/services/processing-job.service";
import { ClarificationRequestService } from "@module/clarification-request/services/clarification-request.service";
import {
    EventType,
    TaskExternalChangedPayload,
    TaskSyncCompletedPayload,
    TaskSyncRequestedPayload,
    TaskUpdatedPayload,
} from "@module/messaging/common/constant";
import { describeExternalChange, externalPatch, isStale, TaskState } from "../common/external-change";
import { OutboxService } from "@module/messaging/services/outbox.service";
import { SpeakerAliasService } from "@module/speaker-alias/services/speaker-alias.service";
import { TranscriptSegmentService } from "@module/transcript-segment/services/transcript-segment.service";
import { TranscriptVersionService } from "@module/transcript-version/services/transcript-version.service";
import { UserService } from "@module/user/service/user.service";
import {
    WorkspaceMemberRole,
    WorkspaceMemberStatus,
} from "@module/workspace-member/common/constant";
import { WorkspaceMemberService } from "@module/workspace-member/services/workspace-member.service";
import { Injectable, Logger } from "@nestjs/common";
import { Sequelize } from "sequelize-typescript";

const ROLE_LABEL: Record<string, string> = {
    OWNER: "Owner",
    ADMIN: "Admin",
    MEMBER: "Member",
    VIEWER: "Viewer",
    PM: "PM",
};

/** Ngày (YYYY-MM-DD) theo giờ Việt Nam: người dùng chọn hạn theo lịch địa phương. */
const vnDay = (d: Date | string | number) =>
    new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(new Date(d));

/** Hạn mới giao không được rơi vào ngày đã qua (hạn cũ đã quá thì giữ nguyên được). */
function assertDeadlineNotPast(deadline: unknown) {
    if (!deadline) return;
    const at = new Date(deadline as string);
    if (Number.isNaN(at.getTime())) throw ApiError.BadRequest("error-deadline-past");
    if (vnDay(at) < vnDay(Date.now())) throw ApiError.BadRequest("error-deadline-past");
}

/** Ghi chú cá nhân được chủ sở hữu cho phép đưa vào biên bản (§6.7). */
export const NOTE_TAG_IN_MINUTES = "use_in_minutes";

export interface CreateMeetingInput {
    workspaceId: string;
    projectId?: string;
    title: string;
    description?: string;
    sourceType: MeetingSourceType;
    meetingUrl?: string;
    accessScope?: MeetingAccessScope;
    scheduledStartAt?: string;
    durationMin?: number;
    agenda?: { title: string; plannedMinutes?: number }[];
    participantIds?: string[];
    /** Người ghi âm chính (thư ký): transcript của người này ai tham dự cũng xem được. */
    recorderId?: string;
    /** Người duyệt biên bản và đề xuất AI của cuộc họp, phải nằm trong danh sách tham dự. */
    approverId?: string;
}

export interface TaskPatch {
    title?: string;
    status?: ActionItemStatus;
    blockedReason?: string;
    assigneeId?: string | null;
    deadline?: string | null;
    priority?: ActionItemPriority;
}

/**
 * Thao tác nghiệp vụ mà route CRUD chung không làm đúng được: route chung chỉ
 * xét một quyền theo phạm vi request, trong khi các bước dưới đây cần điều
 * kiện "cuộc họp mình tạo", "task giao cho mình", "ghi chú của mình", hoặc
 * phải đổi nhiều bảng cùng lúc.
 */
@Injectable()
export class WorkflowService {
    private readonly logger = new Logger(WorkflowService.name);

    constructor(
        private readonly permissionService: PermissionService,
        private readonly meetingService: MeetingService,
        private readonly meetingMinutesService: MeetingMinutesService,
        private readonly minutesVersionService: MinutesVersionService,
        private readonly reviewBatchService: ReviewBatchService,
        private readonly reviewItemService: ReviewItemService,
        private readonly actionItemService: ActionItemService,
        private readonly actionItemCommentService: ActionItemCommentService,
        private readonly decisionService: DecisionService,
        private readonly noteService: NoteService,
        private readonly agendaItemService: AgendaItemService,
        private readonly meetingParticipantService: MeetingParticipantService,
        private readonly transcriptVersionService: TranscriptVersionService,
        private readonly transcriptSegmentService: TranscriptSegmentService,
        private readonly speakerAliasService: SpeakerAliasService,
        private readonly meetingProcessingService: MeetingProcessingService,
        private readonly outboxService: OutboxService,
        private readonly workspaceMemberService: WorkspaceMemberService,
        private readonly userService: UserService,
        private readonly meetingAccessService: MeetingAccessService,
        private readonly invitationService: InvitationService,
        private readonly projectService: ProjectService,
        private readonly projectMemberService: ProjectMemberService,
        private readonly knowledgeIndexService: KnowledgeIndexService,
        private readonly meetingRecordService: MeetingRecordService,
        private readonly clarificationRequestService: ClarificationRequestService,
        private readonly activityLogService: ActivityLogService,
        private readonly minutesTemplateService: MinutesTemplateService,
        private readonly processingJobService: ProcessingJobService,
        private readonly minioService: MinioService,
        private readonly workspaceService: WorkspaceService,
        private readonly sequelize: Sequelize,
    ) {}

    /* ------------------------------------------- sửa transcript, workspace, dự án */

    /**
     * Sửa chữ một đoạn transcript (máy nghe nhầm). Cùng quyền với gán người nói; giữ lời
     * máy nghe ban đầu ở `rawText` để đối chiếu.
     */
    async editSegmentText(
        userId: string,
        meetingId: string,
        segmentId: string,
        text: string,
        transcriptVersionId?: string,
    ) {
        const value = text.trim();
        if (!value) throw ApiError.BadRequest("error-segment-text-empty");
        const { version } = await this.editableTranscript(userId, meetingId, transcriptVersionId);
        const segment = await this.transcriptSegmentService.getOne(null, {
            _id: segmentId,
            transcriptVersionId: version._id,
        });
        if (!segment) throw ApiError.NotFound("error-transcript-not-found");
        if (segment.text === value) return segment;
        return this.transcriptSegmentService.updateById(null, segment._id, {
            text: value,
            rawText: segment.rawText || segment.text,
        } as never);
    }

    /** Đổi tên, múi giờ của workspace. */
    async updateWorkspace(userId: string, workspaceId: string, patch: { name?: string; timezone?: string }) {
        await this.permissionService.assert(userId, workspaceId, Permission.WORKSPACE_SETTINGS_UPDATE);
        const update: Record<string, unknown> = {};
        if (patch.name !== undefined) {
            const name = patch.name.trim();
            if (!name) throw ApiError.BadRequest("error-workspace-name-empty");
            update.name = name;
        }
        if (patch.timezone) update.timezone = patch.timezone;
        if (!Object.keys(update).length) return this.workspaceService.getById(null, workspaceId);
        return this.workspaceService.updateById(null, workspaceId, update as never);
    }

    /** Rời workspace: Owner phải chuyển quyền sở hữu trước. Gỡ luôn khỏi các dự án của workspace. */
    async leaveWorkspace(userId: string, workspaceId: string) {
        const member = await this.workspaceMemberService.getOne(null, { workspaceId, userId });
        if (!member) throw ApiError.NotFound("error-user-not-in-workspace");
        if (member.role === WorkspaceMemberRole.OWNER) throw ApiError.BadRequest("error-owner-cannot-leave");
        if (member.status === WorkspaceMemberStatus.ACTIVE) await this.assertHasOtherWorkspace(userId, workspaceId);
        const projects = await this.projectService.getMany(null, { workspaceId });
        for (const p of projects) {
            const pm = await this.projectMemberService.getOne(null, { projectId: p._id, userId });
            if (pm) await this.projectMemberService.deleteById(null, pm._id);
        }
        await this.workspaceMemberService.deleteById(null, member._id);
        await this.activityLogService.record({
            workspaceId,
            actorId: userId,
            type: ActivityType.PERMISSION_GRANTED,
            target: `${await this.nameOf(userId)} rời workspace`,
        });
        return { left: true };
    }

    /** Còn ít nhất một workspace khác đang hoạt động, để đăng nhập vẫn có chỗ vào. */
    private async assertHasOtherWorkspace(userId: string, workspaceId: string) {
        const others = await this.workspaceMemberService.getMany(null, {
            userId,
            status: WorkspaceMemberStatus.ACTIVE,
            workspaceId: { $ne: workspaceId },
        });
        const alive = others.length
            ? await this.workspaceService.getMany(null, {
                  _id: { $in: others.map((m) => m.workspaceId) },
                  deletedAt: null,
              })
            : [];
        if (!alive.length) throw ApiError.BadRequest("error-last-workspace");
    }

    /**
     * Owner xoá workspace (xoá mềm): workspace biến mất với mọi thành viên, dữ
     * liệu vẫn nằm trong cơ sở dữ liệu để khôi phục khi cần. Phải gõ lại đúng tên.
     */
    async deleteWorkspace(userId: string, workspaceId: string, confirmName: string) {
        const workspace = await this.workspaceService.getOne(null, { _id: workspaceId, deletedAt: null });
        if (!workspace) throw ApiError.NotFound("error-workspace-not-found");
        await this.permissionService.assert(userId, workspaceId, Permission.WORKSPACE_DELETE);
        if ((confirmName ?? "").trim() !== workspace.name.trim()) {
            throw ApiError.BadRequest("error-workspace-name-mismatch");
        }
        await this.assertHasOtherWorkspace(userId, workspaceId);
        await this.activityLogService.record({
            workspaceId,
            actorId: userId,
            type: ActivityType.PERMISSION_GRANTED,
            target: `${await this.nameOf(userId)} xoá workspace ${workspace.name}`,
        });
        await this.workspaceService.updateById(null, workspaceId, { deletedAt: new Date() } as never);
        return { deleted: true };
    }

    /** Sửa tên, mô tả, lưu trữ / khôi phục dự án. */
    async updateProject(
        userId: string,
        projectId: string,
        patch: { name?: string; description?: string | null; status?: ProjectStatus },
    ) {
        const project = await this.projectService.getOne(null, { _id: projectId, deletedAt: null });
        if (!project) throw ApiError.NotFound("error-project-not-found");
        await this.permissionService.assert(userId, project.workspaceId, Permission.PROJECT_UPDATE, { projectId });
        const update: Record<string, unknown> = {};
        if (patch.name !== undefined) {
            const name = patch.name.trim();
            if (!name) throw ApiError.BadRequest("error-project-name-empty");
            update.name = name;
        }
        if (patch.description !== undefined) update.description = patch.description?.trim() || null;
        if (patch.status) update.status = patch.status;
        if (!Object.keys(update).length) return project;
        return this.projectService.updateById(null, project._id, update as never);
    }

    /** Xoá mềm dự án (Owner/Admin); cuộc họp, task vẫn giữ trong cơ sở dữ liệu. */
    async deleteProject(userId: string, projectId: string) {
        const project = await this.projectService.getOne(null, { _id: projectId, deletedAt: null });
        if (!project) throw ApiError.NotFound("error-project-not-found");
        await this.permissionService.assert(userId, project.workspaceId, Permission.PROJECT_DELETE, { projectId });
        await this.projectService.updateById(null, project._id, { deletedAt: new Date() } as never);
        return { _id: project._id };
    }

    /* ------------------------------------------------------- tiện ích */

    /** Tên hiển thị để ghi nhật ký (fullname, không có thì username). */
    private async nameOf(userId: string | null | undefined) {
        if (!userId) return "—";
        const [user] = await this.userService.getMany(null, { _id: userId }, { enableDataPartition: false } as any);
        return user?.fullname || user?.username || userId;
    }

    private async meetingFor(
        userId: string,
        meetingId: string,
        permission: Permission,
    ): Promise<Meeting> {
        const meeting = await this.meetingService.getOne(null, {
            _id: meetingId,
            deletedAt: null,
        });
        if (!meeting) throw ApiError.NotFound("error-meeting-not-found");
        await this.permissionService.assertOnMeeting(userId, meeting, permission);
        return meeting;
    }

    /**
     * Lập chỉ mục tri thức là việc phụ của thao tác nghiệp vụ: bản ghi chính
     * thức đã lưu thì không được trả lỗi cho người dùng chỉ vì bước này. Thiếu
     * thì bù bằng POST /workflow/knowledge/reindex.
     */
    private async indexQuietly(what: string, run: () => Promise<unknown>) {
        try {
            await run();
        } catch (err) {
            this.logger.warn(`Không xin lập chỉ mục ${what}: ${err.message}`);
        }
    }

    private async taskFor(
        userId: string,
        taskId: string,
        permission: Permission,
    ): Promise<ActionItem> {
        const task = await this.actionItemService.getOne(null, {
            _id: taskId,
            deletedAt: null,
        });
        if (!task) throw ApiError.NotFound("error-task-not-found");
        await this.permissionService.assertOnTask(userId, task, permission);
        return task;
    }

    /* ------------------------------------------------------- cuộc họp */

    /** Tạo cuộc họp kèm agenda và người tham dự trong một lần gọi. */
    async createMeeting(userId: string, input: CreateMeetingInput) {
        await this.permissionService.assert(
            userId,
            input.workspaceId,
            Permission.MEETING_CREATE,
            { projectId: input.projectId },
        );
        // Kiểm tra người tham dự trước khi ghi gì: lỗi giữa chừng không để lại
        // cuộc họp tạo dở.
        const participantIds = [...new Set([userId, ...(input.participantIds ?? [])])];
        if (input.recorderId && !participantIds.includes(input.recorderId)) {
            throw ApiError.BadRequest("error-user-not-participant");
        }
        if (input.approverId && !participantIds.includes(input.approverId)) {
            throw ApiError.BadRequest("error-user-not-participant");
        }
        const members = await this.workspaceMemberService.getMany(null, {
            workspaceId: input.workspaceId,
            userId: { $in: participantIds },
        });
        if (members.length !== participantIds.length) {
            throw ApiError.BadRequest("error-user-not-in-workspace");
        }
        // Cuộc họp của dự án chỉ mời được thành viên dự án (người tạo luôn có mặt).
        if (input.projectId) {
            const inProject = await this.projectMemberService.getMany(null, {
                workspaceId: input.workspaceId,
                projectId: input.projectId,
                userId: { $in: participantIds },
            });
            const allowed = new Set([userId, ...inProject.map((m) => m.userId)]);
            if (participantIds.some((id) => !allowed.has(id))) {
                throw ApiError.BadRequest("error-user-not-in-project");
            }
        }
        const users = await this.userService.getMany(
            null,
            { _id: { $in: participantIds } },
            { enableDataPartition: false },
        );
        const userOf = new Map(users.map((u) => [u._id, u]));

        // Cuộc họp không thuộc dự án thì không có quyền dự án nào để dựa vào:
        // phải giới hạn theo danh sách truy cập, không thì cả người tạo cũng
        // không xem được.
        const accessScope = input.projectId
            ? (input.accessScope ?? MeetingAccessScope.PROJECT)
            : MeetingAccessScope.RESTRICTED;

        const start = input.scheduledStartAt
            ? new Date(input.scheduledStartAt)
            : undefined;
        const end =
            start && input.durationMin
                ? new Date(start.getTime() + input.durationMin * 60000)
                : undefined;

        const meeting = await this.meetingService.create(null, {
            workspaceId: input.workspaceId,
            projectId: input.projectId || null,
            title: input.title,
            description: input.description,
            sourceType: input.sourceType,
            meetingUrl: input.meetingUrl,
            language: "vi",
            accessScope,
            // Tải tệp lên thì cuộc họp coi như đã diễn ra.
            status:
                input.sourceType === MeetingSourceType.UPLOAD
                    ? MeetingStatus.ENDED
                    : MeetingStatus.SCHEDULED,
            scheduledStartAt: start,
            scheduledEndAt: end,
            approverId: input.approverId || undefined,
            createdById: userId,
        });

        const agenda = (input.agenda ?? []).filter((a) => a.title?.trim());
        for (const [i, item] of agenda.entries()) {
            await this.agendaItemService.create(null, {
                workspaceId: input.workspaceId,
                meetingId: meeting._id,
                title: item.title.trim(),
                sequence: i + 1,
                plannedMinutes: item.plannedMinutes,
            });
        }

        for (const participantId of participantIds) {
            const u = userOf.get(participantId);
            await this.meetingParticipantService.create(null, {
                workspaceId: input.workspaceId,
                meetingId: meeting._id,
                userId: participantId,
                displayName: u?.fullname || u?.username || participantId,
                email: u?.email,
                role:
                    participantId === input.recorderId
                        ? MeetingParticipantRole.SECRETARY
                        : participantId === userId
                          ? MeetingParticipantRole.HOST
                          : MeetingParticipantRole.PARTICIPANT,
            });
        }
        if (accessScope === MeetingAccessScope.RESTRICTED) {
            // MeetingService.create đã cấp MANAGER cho người tạo; người tham dự
            // khác được xem.
            for (const participantId of participantIds) {
                if (participantId === userId) continue;
                await this.meetingAccessService.create(null, {
                    workspaceId: input.workspaceId,
                    meetingId: meeting._id,
                    userId: participantId,
                    role: MeetingAccessRole.VIEWER,
                    grantedById: userId,
                });
            }
        }
        return meeting;
    }

    /** Agenda và người tham dự của một cuộc họp. */
    async getMeetingInfo(userId: string, meetingId: string) {
        await this.meetingFor(userId, meetingId, Permission.MEETING_VIEW);
        const [agenda, participants] = await Promise.all([
            this.agendaItemService.getMany(null, { meetingId }),
            this.meetingParticipantService.getMany(null, { meetingId }),
        ]);
        return {
            agenda: [...agenda].sort((a, b) => a.sequence - b.sequence),
            participants,
        };
    }

    /* ------------------------------------------------------- biên bản */

    /**
     * Nội dung cuộc họp người này xem được: danh sách bản ghi (mỗi người ghi
     * một bản), transcript, biên bản và đề xuất AI của bản đang chọn, cùng các
     * thao tác được phép trên bản đó. Quy tắc xem ở MeetingRecordService.
     */
    async getMeetingContent(userId: string, meetingId: string, recordId?: string) {
        const meeting = await this.meetingFor(userId, meetingId, Permission.MEETING_VIEW);
        const view = await this.meetingRecordService.recordsOf(userId, meeting);
        const record =
            (recordId && view.records.find((r) => r.transcript._id === recordId)) ||
            view.records[0] ||
            null;
        const granted = await this.permissionService.resolve(userId, meeting.workspaceId, {
            meetingId,
            projectId: meeting.projectId,
        });

        const recorderIds = [...new Set(view.records.map((r) => r.recordedById).filter(Boolean))];
        const recorders = recorderIds.length
            ? await this.userService.getMany(null, { _id: { $in: recorderIds } }, {
                  enableDataPartition: false,
              } as any)
            : [];
        const nameOf = new Map(recorders.map((u) => [u._id, u.fullname || u.username]));

        const segments = record
            ? await this.transcriptSegmentService.getMany(null, {
                  transcriptVersionId: record.transcript._id,
              })
            : [];
        // Tên đặt cho nhãn người nói (kể cả tên tự nhập cho khách không có tài khoản).
        const aliases = record
            ? await this.speakerAliasService.getMany(null, { transcriptVersionId: record.transcript._id })
            : [];
        const minutes = record?.minutes ?? null;
        const reviewItems = minutes ? await this.reviewItemsOf(meetingId, minutes) : [];

        const status = minutes?.status as MinutesVersionStatus | undefined;
        const open = !view.approved;
        // Ghi âm cá nhân không có bước gửi duyệt / duyệt.
        const personal = !meeting.projectId;
        return {
            records: view.records.map((r) => ({
                id: r.transcript._id,
                recordedById: r.recordedById,
                recordedByName: r.recordedById ? nameOf.get(r.recordedById) : undefined,
                source: r.transcript.source,
                createdAt: (r.transcript as unknown as { createdAt?: Date }).createdAt,
                designated: r.designated,
                recordingNo: r.recordingNo,
                official: r.official,
                mine: r.mine,
                minutesStatus: r.minutes?.status ?? null,
            })),
            selectedId: record?.transcript._id ?? null,
            // Khách chỉ xem biên bản: không có quyền xem transcript thì không trả lời nói.
            transcript:
                record?.mine || granted.has(Permission.TRANSCRIPT_VIEW)
                    ? [...segments].sort((a, b) => a.sequence - b.sequence)
                    : [],
            aliases: aliases.map((a) => ({
                speakerLabel: a.speakerLabel,
                displayName: a.displayName,
                userId: a.userId ?? null,
            })),
            minutes,
            reviewItems,
            can: {
                editTranscript:
                    !!record && (record.mine || granted.has(Permission.TRANSCRIPT_UPDATE)),
                reanalyze:
                    !!record && open && (record.mine || granted.has(Permission.TRANSCRIPT_UPDATE)),
                // Đã gửi duyệt thì khoá sửa, để người duyệt đọc đúng bản sẽ được chốt.
                // Không duyệt thì biên bản về nháp và sửa lại được.
                editMinutes: !!record?.mine && open && status === MinutesVersionStatus.DRAFT,
                // Chỉ bản ghi của thư ký (người được chỉ định ghi âm) mới gửi duyệt;
                // bản ghi của người khác chỉ để người đó xem, không vào luồng duyệt.
                submit:
                    !personal && !!record?.mine && !!record?.designated && open && status === MinutesVersionStatus.DRAFT,
                approve:
                    !personal &&
                    open &&
                    granted.has(Permission.MINUTES_APPROVE) &&
                    (status === MinutesVersionStatus.PENDING_APPROVAL ||
                        (status === MinutesVersionStatus.DRAFT && !!record?.mine && !!record?.designated)),
                reject:
                    !personal &&
                    open &&
                    granted.has(Permission.MINUTES_APPROVE) &&
                    status === MinutesVersionStatus.PENDING_APPROVAL,
            },
        };
    }

    /** Đề xuất AI đi cùng một phiên bản biên bản: cùng lần chạy AI, không thì lô mới nhất của transcript đó. */
    private async reviewItemsOf(
        meetingId: string,
        minutes: { aiRunId?: string; sourceTranscriptVersionId?: string },
    ) {
        if (!minutes.sourceTranscriptVersionId) return [];
        const batches = await this.reviewBatchService.getMany(null, {
            meetingId,
            sourceTranscriptVersionId: minutes.sourceTranscriptVersionId,
        });
        const batch =
            batches.find((b) => minutes.aiRunId && b.aiRunId === minutes.aiRunId) ??
            [...batches].sort(
                (a, b) =>
                    new Date((b as any).createdAt).getTime() - new Date((a as any).createdAt).getTime(),
            )[0];
        return batch ? this.reviewItemService.getMany(null, { reviewBatchId: batch._id }) : [];
    }

    /**
     * Bản ghi người này đang thao tác: theo id transcript hoặc id biên bản nếu
     * có, không thì bản nên mở trước (cùng quy tắc với getMeetingContent).
     */
    private async recordFor(
        userId: string,
        meeting: Meeting,
        target: { transcriptVersionId?: string; minutesVersionId?: string } = {},
    ) {
        const view = await this.meetingRecordService.recordsOf(userId, meeting);
        const record = target.minutesVersionId
            ? view.records.find((r) => r.minutes?._id === target.minutesVersionId)
            : target.transcriptVersionId
              ? view.records.find((r) => r.transcript._id === target.transcriptVersionId)
              : view.records[0];
        return { view, record };
    }

    private async minutesFor(userId: string, meeting: Meeting, minutesVersionId?: string) {
        const { view, record } = await this.recordFor(userId, meeting, { minutesVersionId });
        if (!record?.minutes) throw ApiError.NotFound("error-minutes-not-found");
        return { view, record, version: record.minutes };
    }

    private expectStatus(actual: string, ...expected: MinutesVersionStatus[]) {
        if (!expected.includes(actual as MinutesVersionStatus)) {
            throw ApiError.BadRequest("error-minutes-status-invalid");
        }
    }

    /** Nháp → chờ duyệt. Chỉ người ghi bản đó, và khi cuộc họp chưa có biên bản được duyệt. */
    async submitMinutes(userId: string, meetingId: string, minutesVersionId?: string) {
        const meeting = await this.meetingFor(userId, meetingId, Permission.MEETING_VIEW);
        const { view, record, version } = await this.minutesFor(userId, meeting, minutesVersionId);
        if (!record.mine) throw ApiError.Forbidden("error-minutes-not-owner");
        if (!record.designated) throw ApiError.Forbidden("error-minutes-not-secretary");
        if (view.approved) throw ApiError.BadRequest("error-minutes-already-approved");
        this.expectStatus(version.status, MinutesVersionStatus.DRAFT);
        return this.minutesVersionService.updateById(null, version._id, {
            status: MinutesVersionStatus.PENDING_APPROVAL,
        });
    }

    /**
     * Sửa biên bản nháp: chỉ người ghi bản đó, trước khi gửi duyệt và trước khi
     * cuộc họp có biên bản được duyệt. Quyết định lưu kèm vào editorContent vì bản AI lấy quyết định
     * từ đề xuất.
     */
    async updateMinutes(
        userId: string,
        meetingId: string,
        edit: {
            minutesVersionId?: string;
            summary?: string;
            decisions?: string[];
            openIssues?: string[];
            sections?: { title: string; content: string }[];
        },
    ) {
        const meeting = await this.meetingFor(userId, meetingId, Permission.MEETING_VIEW);
        const { view, record, version } = await this.minutesFor(userId, meeting, edit.minutesVersionId);
        if (!record.mine) throw ApiError.Forbidden("error-minutes-not-owner");
        if (view.approved) throw ApiError.BadRequest("error-minutes-already-approved");
        if (version.status === MinutesVersionStatus.PENDING_APPROVAL) {
            throw ApiError.BadRequest("error-minutes-pending-approval");
        }
        this.expectStatus(version.status, MinutesVersionStatus.DRAFT);
        const clean = (list?: string[]) => list?.map((s) => s.trim()).filter(Boolean);
        const decisions = clean(edit.decisions);
        const openIssues = clean(edit.openIssues);
        await this.activityLogService.record({
            workspaceId: meeting.workspaceId,
            actorId: userId,
            type: ActivityType.MINUTES_EDITED,
            target: `${meeting.title} · v${version.versionNo}`,
            meetingId,
            projectId: meeting.projectId,
        });
        return this.minutesVersionService.updateById(null, version._id, {
            ...(edit.summary !== undefined ? { summary: edit.summary.trim() } : {}),
            ...(openIssues ? { openIssues: openIssues.map((title) => ({ title })) } : {}),
            ...(decisions || edit.sections
                ? {
                      editorContent: {
                          ...(version.editorContent ?? {}),
                          ...(decisions ? { decisions } : {}),
                          ...(edit.sections
                              ? {
                                    sections: edit.sections.map((s) => ({
                                        title: String(s.title ?? "").trim(),
                                        content: String(s.content ?? "").trim(),
                                    })),
                                }
                              : {}),
                      },
                  }
                : {}),
        });
    }

    /**
     * Chờ duyệt → đã duyệt. Người duyệt (PM, Owner/Admin) duyệt bản đã gửi;
     * bản nháp của chính mình thì duyệt thẳng, khỏi gửi cho chính mình. Mỗi
     * cuộc họp một biên bản được duyệt: từ đó mọi người xem nó và transcript
     * nguồn của nó.
     */
    async approveMinutes(userId: string, meetingId: string, minutesVersionId?: string) {
        const meeting = await this.meetingFor(userId, meetingId, Permission.MINUTES_APPROVE);
        const { view, record, version } = await this.minutesFor(userId, meeting, minutesVersionId);
        if (view.approved) throw ApiError.BadRequest("error-minutes-already-approved");
        // Chỉ biên bản của thư ký vào luồng duyệt; thư ký là chính người duyệt thì duyệt thẳng bản nháp.
        if (!record.designated) throw ApiError.Forbidden("error-minutes-not-secretary");
        if (record.mine) {
            this.expectStatus(
                version.status,
                MinutesVersionStatus.DRAFT,
                MinutesVersionStatus.PENDING_APPROVAL,
            );
        } else {
            this.expectStatus(version.status, MinutesVersionStatus.PENDING_APPROVAL);
        }
        const approved = await this.minutesVersionService.updateById(
            null,
            version._id,
            {
                status: MinutesVersionStatus.APPROVED,
                approvedById: userId,
                approvedAt: new Date(),
            },
        );
        const minutes = await this.meetingMinutesService.getOne(null, { meetingId });
        await this.meetingMinutesService.updateById(null, minutes._id, {
            currentVersionId: version._id,
            approvedVersionId: version._id,
        });
        // Bản đã duyệt và transcript nguồn của nó giờ ai xem cuộc họp cũng thấy:
        // đưa vào kho hỏi đáp (ai-worker bỏ bản duyệt trước của cùng cuộc họp).
        await this.indexQuietly(`biên bản ${version._id}`, () =>
            this.knowledgeIndexService.indexMinutes(meeting, approved),
        );
        await this.meetingProcessingService.indexTranscript(meeting, record.transcript._id);
        // Transcript của thư ký cũng công khai từ lúc này: đưa vào kho hỏi đáp.
        const secretaries = await this.meetingParticipantService.getMany(null, {
            meetingId,
            role: MeetingParticipantRole.SECRETARY,
        });
        for (const s of secretaries.filter((p) => p.userId)) {
            const own = (await this.meetingRecordService.recordsOf(s.userId, meeting)).records.find((r) => r.mine);
            if (own && own.transcript._id !== record.transcript._id) {
                await this.meetingProcessingService.indexTranscript(meeting, own.transcript._id);
            }
        }
        await this.activityLogService.record({
            workspaceId: meeting.workspaceId,
            actorId: userId,
            type: ActivityType.MINUTES_APPROVED,
            target: `${meeting.title} · v${version.versionNo}`,
            meetingId,
            projectId: meeting.projectId,
        });
        return approved;
    }

    /**
     * Không duyệt: bắt buộc nêu lý do, biên bản về nháp để người ghi sửa.
     * Lý do lưu ở phiên bản và hiện lại cho người ghi.
     */
    async rejectMinutes(userId: string, meetingId: string, reason: string, minutesVersionId?: string) {
        const meeting = await this.meetingFor(userId, meetingId, Permission.MINUTES_APPROVE);
        const text = reason?.trim();
        if (!text) throw ApiError.BadRequest("error-reject-reason-required");
        const { version } = await this.minutesFor(userId, meeting, minutesVersionId);
        this.expectStatus(
            version.status,
            MinutesVersionStatus.DRAFT,
            MinutesVersionStatus.PENDING_APPROVAL,
        );
        return this.minutesVersionService.updateById(null, version._id, {
            status: MinutesVersionStatus.DRAFT,
            rejectedReason: text,
            rejectedById: userId,
            rejectedAt: new Date(),
        });
    }

    /**
     * Biên bản đã duyệt không sửa trực tiếp (§13.5): tạo phiên bản nháp mới
     * chép nội dung bản đã duyệt, bản cũ giữ nguyên.
     */
    async newMinutesDraft(userId: string, meetingId: string) {
        await this.meetingFor(userId, meetingId, Permission.MINUTES_APPROVE);
        const minutes = await this.meetingMinutesService.getOne(null, { meetingId });
        const version = minutes?.approvedVersionId
            ? await this.minutesVersionService.getById(null, minutes.approvedVersionId)
            : null;
        if (!version) throw ApiError.NotFound("error-minutes-not-found");
        this.expectStatus(version.status, MinutesVersionStatus.APPROVED);
        const versions = await this.minutesVersionService.getMany(null, {
            meetingMinutesId: minutes._id,
        });
        const draft = await this.minutesVersionService.create(null, {
            workspaceId: version.workspaceId,
            meetingMinutesId: minutes._id,
            versionNo: Math.max(0, ...versions.map((v) => v.versionNo)) + 1,
            summary: version.summary,
            openIssues: version.openIssues,
            editorContent: version.editorContent,
            templateKey: version.templateKey,
            status: MinutesVersionStatus.DRAFT,
            sourceTranscriptVersionId: version.sourceTranscriptVersionId,
            recordedById: version.recordedById,
        });
        await this.meetingMinutesService.updateById(null, minutes._id, {
            currentVersionId: draft._id,
        });
        return draft;
    }

    /**
     * Chạy lại bước xử lý bị lỗi của bản ghi mình (PM: của bất kỳ ai), dùng
     * tệp đã lưu — không phải tải lại.
     */
    async retryProcessing(userId: string, meetingId: string) {
        const meeting = await this.meetingFor(userId, meetingId, Permission.MEETING_VIEW);
        const anyRecorder = await this.permissionService.can(
            userId,
            meeting.workspaceId,
            Permission.TRANSCRIPT_UPDATE,
            { meetingId, projectId: meeting.projectId },
        );
        return this.meetingProcessingService.retryFailed(meeting, userId, anyRecorder);
    }

    /**
     * Tình trạng tích hợp (Cài đặt › Tích hợp) và lịch sử đồng bộ công việc.
     * Trello/Telegram cấu hình trên máy chủ: trạng thái suy ra từ kết quả đồng
     * bộ gần nhất (synced → đã kết nối, skipped → chưa cấu hình, failed → lỗi).
     */
    async getIntegrations(userId: string, workspaceId: string) {
        await this.permissionService.assert(userId, workspaceId, Permission.INTEGRATION_MANAGE);
        const tasks = await this.actionItemService.getMany(null, { workspaceId, deletedAt: null });
        const history = tasks
            .flatMap((t) =>
                (t.externalLinks ?? []).map((link) => ({
                    taskId: t._id,
                    title: t.title,
                    projectId: t.projectId ?? null,
                    provider: link.provider,
                    status: link.status,
                    externalId: link.externalId ?? null,
                    externalUrl: link.externalUrl ?? null,
                    error: link.error ?? null,
                    syncedAt: link.syncedAt ?? null,
                })),
            )
            .sort((a, b) => String(b.syncedAt ?? "").localeCompare(String(a.syncedAt ?? "")));
        const providers = ["trello", "telegram"].map((key) => {
            const own = history.filter((h) => h.provider === key);
            const last = own[0];
            return {
                key,
                status: !last
                    ? "unknown"
                    : last.status === "synced"
                      ? "connected"
                      : last.status === "skipped"
                        ? "not_configured"
                        : "error",
                failed: own.filter((h) => h.status === "failed").length,
                lastSyncAt: last?.syncedAt ?? null,
            };
        });
        return { providers, history: history.slice(0, 100) };
    }

    /** Nhật ký hoạt động của workspace (Owner/Admin), mới nhất trước. */
    async listActivity(userId: string, workspaceId: string, type?: string) {
        await this.permissionService.assert(userId, workspaceId, Permission.WORKSPACE_AUDIT_VIEW);
        const rows = await this.activityLogService.getMany(null, {
            workspaceId,
            ...(type ? { type } : {}),
        });
        return rows
            .map((r) => ({ ...r, createdAt: (r as unknown as { createdAt?: Date }).createdAt }))
            .sort((a, b) => new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime())
            .slice(0, 300);
    }

    /* ------------------------------------------------------- mẫu biên bản */

    /** Mẫu biên bản của workspace, kèm các dự án đang dùng mẫu. */
    async listMinutesTemplates(userId: string, workspaceId: string) {
        await this.permissionService.assert(userId, workspaceId, Permission.WORKSPACE_VIEW);
        const [templates, projects] = await Promise.all([
            this.minutesTemplateService.listFor(workspaceId),
            this.projectService.getMany(null, { workspaceId, deletedAt: null }),
        ]);
        return templates.map((t) => ({
            ...t,
            projectIds: projects.filter((p) => p.minutesTemplateId === t._id).map((p) => p._id),
        }));
    }

    private cleanSections(sections?: string[]) {
        const list = (sections ?? []).map((s) => s.trim()).filter(Boolean);
        if (!list.length) throw ApiError.BadRequest("error-template-sections-required");
        return list;
    }

    /** Gán mẫu cho đúng các dự án đã chọn; dự án bỏ chọn thì bỏ mẫu. */
    private async assignTemplate(workspaceId: string, templateId: string, projectIds?: string[]) {
        if (!projectIds) return;
        const projects = await this.projectService.getMany(null, { workspaceId, deletedAt: null });
        for (const p of projects) {
            const want = projectIds.includes(p._id);
            if (want && p.minutesTemplateId !== templateId) {
                await this.projectService.updateById(null, p._id, { minutesTemplateId: templateId });
            } else if (!want && p.minutesTemplateId === templateId) {
                await this.projectService.updateById(null, p._id, { minutesTemplateId: null });
            }
        }
    }

    private async templateFor(userId: string, templateId: string) {
        const template = await this.minutesTemplateService.getById(null, templateId);
        if (!template) throw ApiError.NotFound("error-template-not-found");
        await this.permissionService.assert(userId, template.workspaceId, Permission.WORKSPACE_SETTINGS_UPDATE);
        return template;
    }

    async createMinutesTemplate(
        userId: string,
        input: { workspaceId: string; name: string; sections: string[]; projectIds?: string[] },
    ) {
        await this.permissionService.assert(userId, input.workspaceId, Permission.WORKSPACE_SETTINGS_UPDATE);
        const name = input.name?.trim();
        if (!name) throw ApiError.BadRequest("error-template-name-required");
        const template = await this.minutesTemplateService.create(null, {
            workspaceId: input.workspaceId,
            name,
            sections: this.cleanSections(input.sections),
            createdById: userId,
        });
        await this.assignTemplate(input.workspaceId, template._id, input.projectIds);
        await this.activityLogService.record({
            workspaceId: input.workspaceId,
            actorId: userId,
            type: ActivityType.TEMPLATE_CHANGED,
            target: `Mẫu biên bản “${name}”: tạo mới`,
        });
        return template;
    }

    async updateMinutesTemplate(
        userId: string,
        templateId: string,
        input: { name?: string; sections?: string[]; projectIds?: string[] },
    ) {
        const template = await this.templateFor(userId, templateId);
        const patch: Record<string, unknown> = {};
        if (input.name !== undefined) {
            const name = input.name.trim();
            if (!name) throw ApiError.BadRequest("error-template-name-required");
            patch.name = name;
        }
        if (input.sections !== undefined) patch.sections = this.cleanSections(input.sections);
        const updated = Object.keys(patch).length
            ? await this.minutesTemplateService.updateById(null, template._id, patch)
            : template;
        await this.assignTemplate(template.workspaceId, template._id, input.projectIds);
        await this.activityLogService.record({
            workspaceId: template.workspaceId,
            actorId: userId,
            type: ActivityType.TEMPLATE_CHANGED,
            target: `Mẫu biên bản “${updated.name}”: sửa`,
        });
        return updated;
    }

    async duplicateMinutesTemplate(userId: string, templateId: string) {
        const template = await this.templateFor(userId, templateId);
        return this.createMinutesTemplate(userId, {
            workspaceId: template.workspaceId,
            name: `${template.name} (bản sao)`,
            sections: template.sections,
        });
    }

    async deleteMinutesTemplate(userId: string, templateId: string) {
        const template = await this.templateFor(userId, templateId);
        await this.assignTemplate(template.workspaceId, template._id, []);
        await this.minutesTemplateService.deleteById(null, template._id);
        await this.activityLogService.record({
            workspaceId: template.workspaceId,
            actorId: userId,
            type: ActivityType.TEMPLATE_CHANGED,
            target: `Mẫu biên bản “${template.name}”: xoá`,
        });
        return { deleted: true };
    }

    /**
     * Âm thanh của một bản ghi mình xem được, để nghe lại cạnh transcript.
     * Bản phụ đề trực tiếp (extension) không có tệp âm thanh.
     */
    async recordAudio(userId: string, meetingId: string, transcriptVersionId?: string) {
        const meeting = await this.meetingFor(userId, meetingId, Permission.AUDIO_LISTEN);
        const { record } = await this.recordFor(userId, meeting, { transcriptVersionId });
        if (!record) throw ApiError.NotFound("error-audio-not-found");
        const jobs = await this.processingJobService.getMany(null, {
            meetingId,
            type: ProcessingJobType.TRANSCRIBE,
        });
        // Tệp nguồn ghi ngay trên transcript; bản cũ chưa ghi thì dò theo lệnh phiên âm.
        const key = record.transcript.recordingKey;
        const job = key
            ? jobs.find((j) => j.payload?.objectKey === key)
            : jobs.find(
                  (j) =>
                      j.result?.transcriptVersionId === record.transcript._id &&
                      j.result?.skipped !== "empty-recording",
              );
        const objectKey: string | undefined = key ?? job?.payload?.objectKey;
        if (!objectKey) throw ApiError.NotFound("error-audio-not-found");
        const bucket: string | undefined = job?.payload?.bucket;
        const stat = await this.minioService.statObject(objectKey, bucket);
        return {
            stream: await this.minioService.getObject(objectKey, bucket),
            size: stat.size,
            mimetype: (stat.metaData?.["content-type"] as string) || "audio/webm",
        };
    }

    /* ------------------------------------------------------- thư ký */

    /**
     * Chỉ định người ghi âm chính (thư ký) trong số người tham dự: transcript
     * của người này mọi người xem cuộc họp đều thấy, kể cả trước khi duyệt.
     * `null` thì bỏ chỉ định.
     */
    async setMeetingRecorder(userId: string, meetingId: string, recorderId: string | null) {
        const meeting = await this.meetingFor(userId, meetingId, Permission.MEETING_UPDATE);
        const participants = await this.meetingParticipantService.getMany(null, { meetingId });
        const target = recorderId ? participants.find((p) => p.userId === recorderId) : null;
        if (recorderId && !target) throw ApiError.BadRequest("error-user-not-participant");
        for (const p of participants) {
            if (p.role === MeetingParticipantRole.SECRETARY && p._id !== target?._id) {
                await this.meetingParticipantService.updateById(null, p._id, {
                    role:
                        p.userId === meeting.createdById
                            ? MeetingParticipantRole.HOST
                            : MeetingParticipantRole.PARTICIPANT,
                });
            }
        }
        if (target && target.role !== MeetingParticipantRole.SECRETARY) {
            await this.meetingParticipantService.updateById(null, target._id, {
                role: MeetingParticipantRole.SECRETARY,
            });
        }
        // Transcript của thư ký mới giờ là bản chung: đưa vào kho hỏi đáp.
        if (recorderId) {
            const view = await this.meetingRecordService.recordsOf(recorderId, meeting);
            const own = view.records.find((r) => r.mine);
            if (own) {
                await this.meetingProcessingService.indexTranscript(meeting, own.transcript._id);
            }
        }
        return this.getMeetingInfo(userId, meetingId);
    }

    /**
     * Chỉ định người duyệt của cuộc họp (duyệt biên bản và đề xuất AI) trong số
     * người tham dự; `null` thì bỏ chỉ định (PM dự án, hoặc người tạo cuộc họp
     * khi dự án chưa có PM).
     */
    async setMeetingApprover(userId: string, meetingId: string, approverId: string | null) {
        const meeting = await this.meetingFor(userId, meetingId, Permission.MEETING_UPDATE);
        if (approverId) {
            const participant = await this.meetingParticipantService.getOne(null, { meetingId, userId: approverId });
            if (!participant) throw ApiError.BadRequest("error-user-not-participant");
        }
        await this.meetingService.updateById(null, meeting._id, { approverId: approverId ?? null } as any);
        return this.getMeetingInfo(userId, meetingId);
    }

    /* ------------------------------------------------------- đề xuất AI */

    private async reviewFor(userId: string, reviewItemId: string, permission: Permission) {
        const item = await this.reviewItemService.getById(null, reviewItemId);
        if (!item) throw ApiError.NotFound("error-review-item-not-found");
        const batch = await this.reviewBatchService.getById(null, item.reviewBatchId);
        const meeting = await this.meetingFor(userId, batch.meetingId, permission);
        return { item, meeting };
    }

    /**
     * Duyệt một đề xuất. Chỉ đề xuất đã duyệt mới thành task/quyết định chính
     * thức, mỗi đề xuất sinh tối đa một bản ghi (§6.9).
     */
    async approveReview(
        userId: string,
        reviewItemId: string,
        edit: {
            title?: string;
            assigneeId?: string | null;
            deadline?: string | null;
            priority?: ActionItemPriority;
            approverId?: string | null;
        },
    ) {
        const { item, meeting } = await this.reviewFor(userId, reviewItemId, Permission.REVIEW_APPROVE);
        if (item.status === ReviewItemStatus.APPROVED) return item;

        const payload: Record<string, unknown> = { ...(item.payload as Record<string, unknown>), ...edit };
        const title = String(payload.title ?? "").trim();
        if (!title) throw ApiError.BadRequest("error-review-title-required");
        if (item.type === ReviewItemType.ACTION_ITEM) {
            // Task chỉ thành việc chính thức khi đã rõ ai làm và hạn khi nào; thiếu
            // thì người duyệt phải sửa đề xuất (hoặc yêu cầu làm rõ) trước.
            if (!payload.assigneeId) throw ApiError.BadRequest("error-review-assignee-required");
            if (!payload.deadline) throw ApiError.BadRequest("error-review-deadline-required");
            assertDeadlineNotPast(payload.deadline);
        }

        const patch: Record<string, unknown> = {
            status: ReviewItemStatus.APPROVED,
            payload,
            editedById: userId,
            editedAt: new Date(),
        };
        // Mô tả và câu gốc chỉ nằm trong đề xuất; đưa kèm vào kho hỏi đáp.
        const extra = reviewExtraOf(payload);
        if (item.type === ReviewItemType.ACTION_ITEM) {
            // Tạo task, đánh dấu đề xuất đã duyệt và ghi sự kiện outbox trong CÙNG
            // một giao dịch: tiến trình chết giữa chừng thì không có task nào thiếu
            // sự kiện đồng bộ (và ngược lại).
            const assigneeName = await this.assigneeNameOf(
                (payload.assigneeId as string) || null,
            );
            const tx = await this.sequelize.transaction();
            let task: ActionItem;
            let updated: unknown;
            try {
                task = await this.actionItemService.create(
                    null,
                    {
                        workspaceId: meeting.workspaceId,
                        projectId: meeting.projectId,
                        meetingId: meeting._id,
                        reviewItemId: item._id,
                        title,
                        proposerId: meeting.createdById,
                        assigneeId: (payload.assigneeId as string) || null,
                        // Người duyệt chọn khi sửa đề xuất; không chọn thì là người bấm Duyệt.
                        approverId: (payload.approverId as string) || userId,
                        deadline: payload.deadline ? new Date(payload.deadline as string) : null,
                        deadlineRawText: payload.deadlineRawText as string,
                        // AI chỉ đọc được câu gốc ("thứ Sáu") mà người duyệt chưa chốt ngày.
                        deadlineNeedsConfirm:
                            !payload.deadline && Boolean(payload.deadlineRawText),
                        priority: (payload.priority as ActionItemPriority) || ActionItemPriority.MEDIUM,
                        status: ActionItemStatus.TODO,
                        source: ActionItemSource.AI,
                        confidence: payload.confidence as number,
                        createdById: userId,
                    },
                    { transaction: tx } as never,
                );
                patch.actionItemId = task._id;
                await this.requestTaskSync(task, meeting, payload, { assigneeName, transaction: tx });
                updated = await this.reviewItemService.updateById(null, item._id, patch as never, {
                    transaction: tx,
                } as never);
                await tx.commit();
            } catch (err) {
                await tx.rollback();
                throw err;
            }
            await this.activityLogService.record({
                workspaceId: meeting.workspaceId,
                actorId: userId,
                type: ActivityType.TASK_APPROVED,
                target: `${title} · ${meeting.title}`,
                meetingId: meeting._id,
                projectId: meeting.projectId,
            });
            await this.indexQuietly(`công việc ${task._id}`, () =>
                this.knowledgeIndexService.indexActionItem(meeting, task, extra),
            );
            return updated;
        } else if (item.type === ReviewItemType.DECISION) {
            const decision = await this.decisionService.create(null, {
                workspaceId: meeting.workspaceId,
                meetingId: meeting._id,
                title,
                decidedById: userId,
                status: DecisionStatus.AGREED,
                source: DecisionSource.AI,
                reviewItemId: item._id,
            });
            patch.decisionId = decision._id;
            await this.indexQuietly(`quyết định ${decision._id}`, () =>
                this.knowledgeIndexService.indexDecision(meeting, decision, extra),
            );
        }
        return this.reviewItemService.updateById(null, item._id, patch);
    }

    async rejectReview(userId: string, reviewItemId: string, reason?: string) {
        const { item } = await this.reviewFor(userId, reviewItemId, Permission.REVIEW_APPROVE);
        if (item.status === ReviewItemStatus.APPROVED) {
            throw ApiError.BadRequest("error-review-already-approved");
        }
        return this.reviewItemService.updateById(null, item._id, {
            status: ReviewItemStatus.REJECTED,
            rejectReason: reason,
            editedById: userId,
            editedAt: new Date(),
        });
    }

    /** Sửa nội dung đề xuất trước khi duyệt (người tạo cuộc họp cũng được). */
    async editReview(userId: string, reviewItemId: string, edit: Record<string, unknown>) {
        const { item } = await this.reviewFor(userId, reviewItemId, Permission.REVIEW_UPDATE);
        const before = (item.payload as Record<string, unknown>)?.deadline;
        if (edit.deadline !== undefined && edit.deadline !== before) assertDeadlineNotPast(edit.deadline);
        return this.reviewItemService.updateById(null, item._id, {
            payload: { ...(item.payload as Record<string, unknown>), ...edit },
            editedById: userId,
            editedAt: new Date(),
        });
    }

    /* ------------------------------------------------------- làm rõ đề xuất */

    /**
     * Người duyệt hỏi lại về một đề xuất trước khi duyệt thành task (thiếu
     * người thực hiện, hạn mơ hồ…). Người được hỏi phải xem được cuộc họp để
     * đọc trích dẫn.
     */
    async requestClarification(
        userId: string,
        reviewItemId: string,
        input: { recipientId: string; question: string },
    ) {
        const { item, meeting } = await this.reviewFor(userId, reviewItemId, Permission.REVIEW_UPDATE);
        if (item.status !== ReviewItemStatus.PENDING) throw ApiError.BadRequest("error-review-closed");
        const question = input.question?.trim();
        if (!question) throw ApiError.BadRequest("error-clarification-empty");
        if (
            !input.recipientId ||
            !(await this.permissionService.canOnMeeting(input.recipientId, meeting, Permission.MEETING_VIEW))
        ) {
            throw ApiError.BadRequest("error-recipient-no-access");
        }
        return this.clarificationRequestService.create(null, {
            workspaceId: meeting.workspaceId,
            meetingId: meeting._id,
            reviewItemId: item._id,
            askedById: userId,
            recipientId: input.recipientId,
            question,
            status: ClarificationStatus.PENDING,
        });
    }

    /**
     * Người được hỏi trả lời; mỗi yêu cầu trả lời một lần. Ngoài lời trả lời, họ
     * chọn được người thực hiện và chốt thời hạn: hai giá trị này được điền luôn vào
     * đề xuất còn chờ duyệt (người duyệt vẫn là người bấm Duyệt), và hiện trong phản
     * hồi cho người đã hỏi.
     */
    async answerClarification(
        userId: string,
        requestId: string,
        input: { answer?: string; assigneeId?: string; deadline?: string },
    ) {
        const request = await this.clarificationRequestService.getById(null, requestId);
        if (!request) throw ApiError.NotFound("error-clarification-not-found");
        if (request.recipientId !== userId) throw ApiError.Forbidden("error-forbidden");
        if (request.status !== ClarificationStatus.PENDING) {
            throw ApiError.BadRequest("error-clarification-answered");
        }
        const text = input.answer?.trim() || "";
        const assigneeId = input.assigneeId?.trim() || undefined;
        const deadline = input.deadline?.trim() || undefined;
        if (!text && !assigneeId && !deadline) throw ApiError.BadRequest("error-clarification-empty");

        const item = await this.reviewItemService.getById(null, request.reviewItemId);
        const payload = { ...((item?.payload as Record<string, unknown>) ?? {}) };
        if (deadline) {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(deadline)) throw ApiError.BadRequest("error-deadline-past");
            if (deadline !== payload.deadline) assertDeadlineNotPast(deadline);
        }
        if (assigneeId) {
            // Người thực hiện phải xem được cuộc họp (thành viên dự án hoặc người dự).
            const meeting = await this.meetingService.getOne(null, { _id: request.meetingId, deletedAt: null });
            if (
                !meeting ||
                !(await this.permissionService.canOnMeeting(assigneeId, meeting, Permission.MEETING_VIEW))
            ) {
                throw ApiError.BadRequest("error-recipient-no-access");
            }
        }
        if (item && item.status === ReviewItemStatus.PENDING && (assigneeId || deadline)) {
            await this.reviewItemService.updateById(null, item._id, {
                payload: {
                    ...payload,
                    ...(assigneeId ? { assigneeId } : {}),
                    ...(deadline ? { deadline } : {}),
                },
                editedById: userId,
                editedAt: new Date(),
            });
        }
        return this.clarificationRequestService.updateById(null, request._id, {
            answer: text,
            answerAssigneeId: assigneeId,
            answerDeadline: deadline,
            status: ClarificationStatus.ANSWERED,
            answeredAt: new Date(),
        });
    }

    /**
     * Yêu cầu làm rõ mình được hỏi, mình đã hỏi, hoặc của đề xuất mình duyệt
     * được — kèm nội dung đề xuất và câu trích trong cuộc họp, vì người được
     * hỏi thường không xem được bản nháp của người ghi.
     */
    async listClarifications(userId: string, workspaceId: string) {
        await this.permissionService.assert(userId, workspaceId, Permission.WORKSPACE_VIEW);
        const requests = await this.clarificationRequestService.getMany(null, { workspaceId });
        if (!requests.length) return [];

        const meetings = await this.meetingService.getMany(null, {
            _id: { $in: [...new Set(requests.map((r) => r.meetingId))] },
            deletedAt: null,
        });
        const meetingOf = new Map(meetings.map((m) => [m._id, m]));
        const reviewer = new Map<string, boolean>();
        const visible = [];
        for (const r of requests) {
            const meeting = meetingOf.get(r.meetingId);
            if (!meeting) continue;
            if (r.recipientId !== userId && r.askedById !== userId) {
                if (!reviewer.has(meeting._id)) {
                    reviewer.set(
                        meeting._id,
                        await this.permissionService.canOnMeeting(userId, meeting, Permission.REVIEW_UPDATE),
                    );
                }
                if (!reviewer.get(meeting._id)) continue;
            }
            visible.push(r);
        }
        if (!visible.length) return [];

        const items = await this.reviewItemService.getMany(null, {
            _id: { $in: [...new Set(visible.map((r) => r.reviewItemId))] },
        });
        const batches = items.length
            ? await this.reviewBatchService.getMany(null, {
                  _id: { $in: [...new Set(items.map((i) => i.reviewBatchId))] },
              })
            : [];
        const sourceOf = new Map(batches.map((b) => [b._id, b.sourceTranscriptVersionId]));
        const versionIds = [...new Set(batches.map((b) => b.sourceTranscriptVersionId).filter(Boolean))];
        const segments = versionIds.length
            ? await this.transcriptSegmentService.getMany(null, {
                  transcriptVersionId: { $in: versionIds },
                  sequence: {
                      $in: [
                          ...new Set(
                              items
                                  .map((i) => Number((i.payload as Record<string, unknown>)?.transcriptSequence))
                                  .filter((n) => Number.isFinite(n)),
                          ),
                      ],
                  },
              })
            : [];
        const itemOf = new Map(items.map((i) => [i._id, i]));

        return visible
            .map((r) => {
                const meeting = meetingOf.get(r.meetingId);
                const item = itemOf.get(r.reviewItemId);
                const payload = (item?.payload ?? {}) as Record<string, any>;
                const source = item ? sourceOf.get(item.reviewBatchId) : undefined;
                const segment = segments.find(
                    (s) => s.transcriptVersionId === source && s.sequence === Number(payload.transcriptSequence),
                );
                return {
                    ...r,
                    createdAt: (r as unknown as { createdAt?: Date }).createdAt,
                    meeting: {
                        _id: meeting._id,
                        title: meeting.title,
                        projectId: meeting.projectId ?? null,
                        startAt: meeting.actualStartAt ?? meeting.scheduledStartAt ?? null,
                    },
                    task: {
                        title: payload.title ?? "",
                        status: item?.status,
                        proposerId: meeting.createdById,
                        assigneeId: payload.assigneeId ?? null,
                        assigneeHint: payload.assigneeHint ?? null,
                        deadline: payload.deadline ?? null,
                        deadlineRawText: payload.deadlineRawText ?? null,
                    },
                    quote: payload.quote
                        ? {
                              text: payload.quote,
                              startMs: segment?.startMs ?? null,
                              speakerUserId: segment?.speakerUserId ?? null,
                              speakerLabel: segment?.speakerLabel ?? null,
                          }
                        : null,
                };
            })
            .sort(
                (a, b) =>
                    new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime(),
            );
    }

    /* ------------------------------------------------------- task */

    /**
     * Cập nhật task. Đổi trạng thái: PM/Admin hoặc người được giao. Giao
     * người, đổi hạn/ưu tiên/tiêu đề: chỉ người có quyền lên kế hoạch (§13.6).
     */
    /**
     * Task tạo tay trong một dự án (không sinh từ đề xuất AI). Giao cho người khác cần
     * quyền giao việc; người nhận phải xem được dự án.
     */
    async createTask(
        userId: string,
        input: {
            workspaceId: string;
            projectId: string;
            title: string;
            assigneeId?: string | null;
            deadline?: string | null;
            priority?: ActionItemPriority;
        },
    ) {
        const scope = { projectId: input.projectId };
        await this.permissionService.assert(
            userId,
            input.workspaceId,
            Permission.TASK_CREATE,
            scope,
        );
        const title = input.title?.trim();
        if (!title) throw ApiError.BadRequest("error-task-title-required");
        const assigneeId = input.assigneeId || null;
        if (assigneeId && assigneeId !== userId) {
            await this.permissionService.assert(
                userId,
                input.workspaceId,
                Permission.TASK_ASSIGN,
                scope,
            );
        }
        if (
            assigneeId &&
            !(await this.permissionService.can(
                assigneeId,
                input.workspaceId,
                Permission.TASK_VIEW,
                scope,
            ))
        ) {
            throw ApiError.BadRequest("error-assignee-no-access");
        }
        assertDeadlineNotPast(input.deadline);
        return this.actionItemService.create(null, {
            workspaceId: input.workspaceId,
            projectId: input.projectId,
            title,
            proposerId: userId,
            assigneeId,
            deadline: input.deadline ? new Date(input.deadline) : null,
            deadlineNeedsConfirm: false,
            priority: input.priority || ActionItemPriority.MEDIUM,
            status: ActionItemStatus.TODO,
            source: ActionItemSource.MANUAL,
            createdById: userId,
        } as never);
    }

    /** Xoá mềm một task (giữ bản ghi để khôi phục, không còn hiện ở danh sách). */
    async deleteTask(userId: string, taskId: string) {
        const task = await this.taskFor(userId, taskId, Permission.TASK_DELETE);
        await this.actionItemService.updateById(null, task._id, {
            deletedAt: new Date(),
        } as never);
        await this.requestTaskUpdate(task, true);
        return { _id: task._id };
    }

    async updateTask(userId: string, taskId: string, patch: TaskPatch) {
        const current = await this.taskFor(userId, taskId, Permission.TASK_VIEW);
        // Giao diện gửi lại cả trường không đổi: chỉ tính là "lên kế hoạch" khi
        // giá trị thật sự khác, để người được giao vẫn đổi được trạng thái.
        const dayOf = (d: Date | string | null | undefined) =>
            d ? new Date(d).toISOString().slice(0, 10) : null;
        const update: Record<string, unknown> = {};
        if (patch.title !== undefined && patch.title !== current.title) {
            update.title = patch.title;
        }
        if (
            patch.assigneeId !== undefined &&
            (patch.assigneeId ?? null) !== (current.assigneeId ?? null)
        ) {
            update.assigneeId = patch.assigneeId;
        }
        if (patch.priority !== undefined && patch.priority !== current.priority) {
            update.priority = patch.priority;
        }
        if (
            patch.deadline !== undefined &&
            dayOf(patch.deadline) !== dayOf(current.deadline)
        ) {
            assertDeadlineNotPast(patch.deadline);
            update.deadline = patch.deadline ? new Date(patch.deadline) : null;
        }
        const planning = Object.keys(update).length > 0;
        const task = await this.taskFor(
            userId,
            taskId,
            planning ? Permission.TASK_ASSIGN : Permission.TASK_STATUS_UPDATE,
        );
        if (patch.status) update.status = patch.status;
        // Lý do bị chặn chưa có cột riêng: ghi vào mô tả để không mất.
        if (patch.status === ActionItemStatus.BLOCKED && patch.blockedReason) {
            update.description = patch.blockedReason;
        }
        const updated = await this.actionItemService.updateById(null, task._id, update);
        if (planning || (patch.status && patch.status !== current.status)) {
            await this.requestTaskUpdate(updated);
        }
        if ("assigneeId" in update) {
            await this.activityLogService.record({
                workspaceId: task.workspaceId,
                actorId: userId,
                type: ActivityType.ASSIGNEE_CHANGED,
                target: `${task.title}: ${await this.nameOf(task.assigneeId)} → ${await this.nameOf(update.assigneeId as string)}`,
                meetingId: task.meetingId,
                projectId: task.projectId,
            });
        }
        // Người làm, hạn, trạng thái đổi thì câu trả lời "ai làm gì" phải đổi theo.
        if (updated?.meetingId) {
            await this.indexQuietly(`công việc ${task._id}`, async () => {
                const meeting = await this.meetingService.getOne(null, {
                    _id: updated.meetingId,
                    deletedAt: null,
                });
                if (!meeting) return;
                const review = updated.reviewItemId
                    ? await this.reviewItemService.getById(null, updated.reviewItemId)
                    : null;
                await this.knowledgeIndexService.indexActionItem(
                    meeting,
                    updated,
                    reviewExtraOf(review?.payload),
                );
            });
        }
        return updated;
    }

    async getTaskComments(userId: string, taskId: string) {
        await this.taskFor(userId, taskId, Permission.TASK_VIEW);
        const comments = await this.actionItemCommentService.getMany(null, {
            actionItemId: taskId,
            deletedAt: null,
        });
        return [...comments].sort(
            (a, b) =>
                new Date((a as { createdAt?: Date }).createdAt ?? 0).getTime() -
                new Date((b as { createdAt?: Date }).createdAt ?? 0).getTime(),
        );
    }

    async addTaskComment(userId: string, taskId: string, body: string) {
        const task = await this.taskFor(userId, taskId, Permission.TASK_COMMENT_CREATE);
        if (!body?.trim()) throw ApiError.BadRequest("error-comment-empty");
        return this.actionItemCommentService.create(null, {
            workspaceId: task.workspaceId,
            actionItemId: task._id,
            authorId: userId,
            body: body.trim(),
        });
    }

    /* ------------------------------------------------------- ghi chú */

    /** Ghi chú chia sẻ của mọi người và ghi chú cá nhân của chính mình. */
    async getNotes(userId: string, meetingId: string) {
        await this.meetingFor(userId, meetingId, Permission.MEETING_VIEW);
        const notes = await this.noteService.getMany(null, {
            meetingId,
            deletedAt: null,
        });
        return notes.filter(
            (n) => n.visibility === NoteVisibility.SHARED || n.authorId === userId,
        );
    }

    async addNote(
        userId: string,
        meetingId: string,
        input: { body: string; type?: NoteType; visibility?: NoteVisibility; recordingMs?: number },
    ) {
        const meeting = await this.meetingFor(userId, meetingId, Permission.MEETING_VIEW);
        if (!input.body?.trim()) throw ApiError.BadRequest("error-note-empty");
        const visibility = input.visibility ?? NoteVisibility.SHARED;
        return this.noteService.create(null, {
            workspaceId: meeting.workspaceId,
            meetingId,
            authorId: userId,
            type: input.type ?? NoteType.INFO,
            visibility,
            sharedAt: visibility === NoteVisibility.SHARED ? new Date() : null,
            body: input.body.trim(),
            recordingMs: input.recordingMs,
            tags: [],
        });
    }

    /** Chỉ chủ ghi chú bật/tắt "Dùng cho biên bản". */
    async toggleNoteInMinutes(userId: string, noteId: string) {
        const note = await this.noteService.getById(null, noteId);
        if (!note || note.deletedAt) throw ApiError.NotFound("error-note-not-found");
        if (note.authorId !== userId) throw ApiError.Forbidden("error-forbidden");
        const tags = new Set<string>((note.tags as unknown as string[]) ?? []);
        if (tags.has(NOTE_TAG_IN_MINUTES)) tags.delete(NOTE_TAG_IN_MINUTES);
        else tags.add(NOTE_TAG_IN_MINUTES);
        return this.noteService.updateById(null, note._id, { tags: [...tags] });
    }

    /* ------------------------------------------------------- người nói */

    /**
     * Gắn một nhãn người nói với một thành viên. Không đổi người được giao của
     * task đã duyệt: chỉ đánh dấu task lấy từ cuộc họp này là cần rà soát (§6.5).
     */
    async assignSpeaker(
        userId: string,
        meetingId: string,
        speakerLabel: string,
        targetUserId: string | null,
        transcriptVersionId?: string,
        /** Tên tự nhập cho người không có tài khoản trong dự án (khách mời…). */
        guestName?: string,
    ) {
        const { meeting, version } = await this.editableTranscript(userId, meetingId, transcriptVersionId);
        const guest = !targetUserId ? guestName?.trim() || null : null;

        if (targetUserId) {
            const member = await this.workspaceMemberService.getOne(null, {
                workspaceId: meeting.workspaceId,
                userId: targetUserId,
            });
            if (!member) throw ApiError.BadRequest("error-user-not-in-workspace");
        }

        const segments = await this.transcriptSegmentService.getMany(null, {
            transcriptVersionId: version._id,
            speakerLabel,
        });
        for (const segment of segments) {
            await this.transcriptSegmentService.updateById(null, segment._id, {
                speakerUserId: targetUserId,
                identityStatus: targetUserId || guest ? "confirmed" : "unknown",
            });
        }

        const alias = await this.speakerAliasService.getOne(null, {
            transcriptVersionId: version._id,
            speakerLabel,
        });
        // Tên hiển thị đi kèm transcript sang AI khi phân tích lại: AI ghi người
        // thực hiện theo tên này thay vì "Người nói 2".
        let displayName = guest ?? speakerLabel;
        if (targetUserId) {
            const [target] = await this.userService.getMany(
                null,
                { _id: targetUserId },
                { enableDataPartition: false } as any,
            );
            displayName = target?.fullname || target?.username || speakerLabel;
        }
        const aliasData = {
            displayName,
            userId: targetUserId,
            confirmedById: targetUserId || guest ? userId : null,
            confirmedAt: targetUserId || guest ? new Date() : null,
        };
        if (alias) {
            await this.speakerAliasService.updateById(null, alias._id, aliasData);
        } else {
            await this.speakerAliasService.create(null, {
                workspaceId: meeting.workspaceId,
                meetingId,
                transcriptVersionId: version._id,
                speakerLabel,
                ...aliasData,
            });
        }

        const tasks = await this.actionItemService.getMany(null, {
            meetingId,
            deletedAt: null,
        });
        for (const task of tasks) {
            await this.actionItemService.updateById(null, task._id, {
                needsReviewReason: "speaker_changed",
            });
        }
        // Xác nhận là thành viên có hồ sơ giọng: học thêm giọng đúng như thu
        // trong cuộc họp này; đổi / bỏ gắn tên thì gỡ bản đã học từ nhãn này.
        const voice = await this.meetingProcessingService.learnSpeakerVoice(
            version,
            speakerLabel,
            targetUserId,
            segments,
        );
        // Tên người nói đổi: lập lại chỉ mục để câu "ai nói gì" dùng tên mới.
        await this.meetingProcessingService.indexTranscript(meeting, version._id);
        await this.activityLogService.record({
            workspaceId: meeting.workspaceId,
            actorId: userId,
            type: ActivityType.SPEAKER_ASSIGNED,
            target: `${speakerLabel} → ${targetUserId || guest ? displayName : "Chưa xác định"} · ${meeting.title}`,
            meetingId,
            projectId: meeting.projectId,
        });
        return { updatedSegments: segments.length, voiceLearned: voice.learned };
    }

    /**
     * Công việc đã duyệt mới được đẩy ra ngoài (Trello, Telegram). Ghi vào
     * outbox để không mất sự kiện; integration-service tự bỏ qua nhà cung cấp
     * chưa cấu hình.
     */
    private async requestTaskSync(
        task: { _id: string; title: string; assigneeId?: string | null; deadline?: Date | null; deadlineRawText?: string; priority: string },
        meeting: Meeting,
        payload: Record<string, unknown>,
        options: { assigneeName?: string; transaction?: unknown } = {},
    ) {
        const assigneeName =
            options.assigneeName ?? (await this.assigneeNameOf(task.assigneeId || null));
        const body: TaskSyncRequestedPayload = {
            actionItemId: task._id,
            meetingId: meeting._id,
            idempotencyKey: `${task._id}:push`,
            task: {
                title: task.title,
                description: (payload.description as string) || undefined,
                assigneeName: assigneeName ?? ((payload.assigneeHint as string) || undefined),
                deadline: task.deadline ? new Date(task.deadline).toISOString() : undefined,
                deadlineRawText: task.deadlineRawText || undefined,
                priority: task.priority,
                meetingTitle: meeting.title,
                sourceQuote: (payload.quote as string) || undefined,
            },
        };
        await this.outboxService.emit({
            aggregateType: "action_item",
            aggregateId: task._id,
            eventType: EventType.TASK_SYNC_REQUESTED,
            workspaceId: meeting.workspaceId,
            payload: body,
            transaction: options.transaction,
        });
    }

    private async assigneeNameOf(assigneeId: string | null): Promise<string | undefined> {
        if (!assigneeId) return undefined;
        const [assignee] = await this.userService.getMany(
            null,
            { _id: assigneeId },
            { enableDataPartition: false } as any,
        );
        return assignee?.fullname || assignee?.username;
    }

    /**
     * Task đã đẩy ra Trello (task từ đề xuất đã duyệt) vừa đổi: báo integration-service
     * cập nhật thẻ. Gửi cả khi chưa có liên kết (thẻ có thể đang được tạo);
     * integration-service bỏ qua task không có thẻ.
     */
    private async requestTaskUpdate(task: ActionItem, deleted = false) {
        if (!task?.reviewItemId) return;
        const body: TaskUpdatedPayload = {
            actionItemId: task._id,
            changedAt: new Date(deleted ? Date.now() : ((task as TaskState).updatedAt ?? Date.now())).toISOString(),
            ...(deleted ? { deleted: true } : {}),
            task: {
                title: task.title,
                status: task.status,
                deadline: task.deadline ? new Date(task.deadline).toISOString() : null,
                assigneeName: task.assigneeId ? await this.nameOf(task.assigneeId) : null,
                priority: task.priority,
            },
        };
        await this.outboxService.emit({
            aggregateType: "action_item",
            aggregateId: task._id,
            eventType: EventType.TASK_UPDATED,
            workspaceId: task.workspaceId,
            payload: body,
        });
    }

    /**
     * Thẻ Trello liên kết vừa được sửa (kéo sang cột khác, đổi tên, đổi hạn): ghi
     * vào task. Không phát lại task.updated: thẻ đã đúng như vậy rồi.
     */
    async onTaskExternalChanged(payload: TaskExternalChangedPayload) {
        const task = await this.actionItemService.getOne(null, {
            _id: payload.actionItemId,
            deletedAt: null,
        });
        if (!task) {
            this.logger.warn(`Thay đổi từ ${payload.provider} cho task không tồn tại ${payload.actionItemId}`);
            return;
        }
        if (isStale(task, payload.changedAt)) {
            this.logger.log(
                `Bỏ thay đổi từ ${payload.provider} cho task ${task._id}: task đã sửa trong MeetingMind sau đó`,
            );
            return;
        }
        const patch = externalPatch(task, payload.changes ?? {});
        if (!patch) return;
        const updated = await this.actionItemService.updateById(null, task._id, patch as never);
        await this.activityLogService.record({
            workspaceId: task.workspaceId,
            actorId: null,
            type: ActivityType.TASK_EXTERNAL_UPDATED,
            target: describeExternalChange(task.title, patch, payload.actor),
            meetingId: task.meetingId,
            projectId: task.projectId,
        });
        this.logger.log(`Task ${task._id} cập nhật từ ${payload.provider}: ${Object.keys(patch).join(", ")}`);
        if (updated?.meetingId) {
            await this.indexQuietly(`công việc ${task._id}`, async () => {
                const meeting = await this.meetingService.getOne(null, {
                    _id: updated.meetingId,
                    deletedAt: null,
                });
                if (!meeting) return;
                const review = updated.reviewItemId
                    ? await this.reviewItemService.getById(null, updated.reviewItemId)
                    : null;
                await this.knowledgeIndexService.indexActionItem(meeting, updated, reviewExtraOf(review?.payload));
            });
        }
    }

    /** integration-service báo kết quả đồng bộ: lưu liên kết để giao diện hiện. */
    async onTaskSyncCompleted(payload: TaskSyncCompletedPayload) {
        const task = await this.actionItemService.getOne(null, { _id: payload.actionItemId });
        if (!task) {
            this.logger.warn(`Kết quả đồng bộ cho công việc không tồn tại ${payload.actionItemId}`);
            return;
        }
        const syncedAt = new Date().toISOString();
        await this.actionItemService.updateById(null, payload.actionItemId, {
            externalLinks: payload.results.map((r) => ({ ...r, syncedAt })),
        });
        const summary = payload.results.map((r) => `${r.provider}=${r.status}`).join(", ");
        this.logger.log(`Đồng bộ công việc ${payload.actionItemId}: ${summary}`);
        for (const failed of payload.results.filter((r) => r.status === "failed")) {
            await this.activityLogService.record({
                workspaceId: task.workspaceId,
                type: ActivityType.SYNC_FAILED,
                target: `${task.title} → ${failed.provider}${failed.error ? ` (${failed.error})` : ""}`,
                meetingId: task.meetingId,
                projectId: task.projectId,
            });
        }
    }

    /**
     * Chạy lại phân tích AI trên transcript hiện tại, thường sau khi đã gán tên
     * người nói. Tạo biên bản nháp và lô đề xuất mới; bản đã duyệt giữ nguyên.
     */
    async reanalyze(userId: string, meetingId: string, transcriptVersionId?: string) {
        const { meeting, version, approved } = await this.editableTranscript(
            userId,
            meetingId,
            transcriptVersionId,
        );
        // Đã có biên bản được duyệt thì bản nháp mới không gửi duyệt được nữa.
        if (approved) throw ApiError.BadRequest("error-minutes-already-approved");
        return this.meetingProcessingService.requestAnalysis(meeting, version._id, {
            rerun: true,
        });
    }

    /**
     * Transcript người này được sửa (gán tên người nói, phân tích lại): bản do
     * chính mình ghi, hoặc bất kỳ bản nào nếu có quyền sửa transcript (PM).
     */
    private async editableTranscript(userId: string, meetingId: string, transcriptVersionId?: string) {
        const meeting = await this.meetingFor(userId, meetingId, Permission.MEETING_VIEW);
        const { view, record } = await this.recordFor(userId, meeting, { transcriptVersionId });
        if (!record) throw ApiError.NotFound("error-transcript-not-found");
        if (
            !record.mine &&
            !(await this.permissionService.can(
                userId,
                meeting.workspaceId,
                Permission.TRANSCRIPT_UPDATE,
                { meetingId, projectId: meeting.projectId },
            ))
        ) {
            throw ApiError.Forbidden("error-forbidden");
        }
        return { meeting, version: record.transcript, approved: view.approved };
    }

    /* ------------------------------------------------------- thành viên */

    /** Thêm một tài khoản đã có vào workspace theo email hoặc tên đăng nhập. */
    async inviteMember(
        userId: string,
        workspaceId: string,
        identifier: string,
        role: WorkspaceMemberRole,
    ) {
        await this.permissionService.assert(
            userId,
            workspaceId,
            Permission.WORKSPACE_MEMBER_INVITE,
        );
        if (role === WorkspaceMemberRole.OWNER) {
            throw ApiError.BadRequest("error-role-invalid");
        }
        const key = identifier.trim().toLowerCase();
        const [byEmail] = await this.userService.getMany(null, { email: key }, { enableDataPartition: false });
        const [byName] = byEmail
            ? [byEmail]
            : await this.userService.getMany(null, { username: key }, { enableDataPartition: false });
        if (!byName) {
            // Chưa có tài khoản: gửi mail mời (link đăng ký / đăng nhập Google).
            if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(key)) {
                return this.invitationService.sendInvite(userId, workspaceId, key, role);
            }
            throw ApiError.NotFound("error-user-not-found");
        }

        const existing = await this.workspaceMemberService.getOne(null, {
            workspaceId,
            userId: byName._id,
        });
        if (existing?.status === WorkspaceMemberStatus.ACTIVE) throw ApiError.BadRequest("error-already-member");
        if (existing?.status === WorkspaceMemberStatus.DISABLED) throw ApiError.BadRequest("error-member-disabled");
        // Người đã có tài khoản không bị thêm thẳng: tạo lời mời `invited`, họ
        // chấp nhận (trong ứng dụng hoặc qua link mail) thì mới thành thành viên.
        // Mời lại người đang chờ thì cập nhật vai trò và gửi lại mail.
        const member = existing
            ? await this.workspaceMemberService.updateById(null, existing._id, {
                  role,
                  invitedById: userId,
                  invitedAt: new Date(),
              })
            : await this.workspaceMemberService.create(null, {
                  workspaceId,
                  userId: byName._id,
                  role,
                  status: WorkspaceMemberStatus.INVITED,
                  invitedById: userId,
                  invitedAt: new Date(),
              });
        const mail = byName.email
            ? await this.invitationService.sendInvite(userId, workspaceId, byName.email.trim().toLowerCase(), role, true)
            : { mailed: false };
        await this.activityLogService.record({
            workspaceId,
            actorId: userId,
            type: ActivityType.PERMISSION_GRANTED,
            target: `Mời ${byName.fullname || byName.username} → ${ROLE_LABEL[role] ?? role} · Workspace`,
        });
        return { ...member, invited: true, pending: true, email: byName.email, mailed: mail.mailed };
    }

    /** Lời mời vào workspace đang chờ mình trả lời (mọi workspace). */
    async listMyInvitations(userId: string) {
        const pending = await this.workspaceMemberService.getMany(null, {
            userId,
            status: WorkspaceMemberStatus.INVITED,
        });
        if (!pending.length) return [];
        const workspaces = await this.workspaceService.getMany(null, {
            _id: { $in: pending.map((m) => m.workspaceId) },
            deletedAt: null,
        });
        const wsOf = new Map(workspaces.map((w) => [w._id, w]));
        const inviterIds = [...new Set(pending.map((m) => m.invitedById).filter((id): id is string => !!id))];
        const names = new Map<string, string>();
        for (const id of inviterIds) names.set(id, await this.nameOf(id));
        return pending
            .filter((m) => wsOf.has(m.workspaceId))
            .map((m) => ({
                workspaceId: m.workspaceId,
                workspaceName: wsOf.get(m.workspaceId)?.name ?? "",
                role: m.role,
                inviterName: m.invitedById ? names.get(m.invitedById) : undefined,
                invitedAt: m.invitedAt ?? (m as { createdAt?: Date }).createdAt,
            }));
    }

    /** Chấp nhận hoặc từ chối lời mời vào workspace. */
    async respondInvitation(userId: string, workspaceId: string, accept: boolean) {
        const member = await this.workspaceMemberService.getOne(null, {
            workspaceId,
            userId,
            status: WorkspaceMemberStatus.INVITED,
        });
        const workspace = member ? await this.workspaceService.getOne(null, { _id: workspaceId, deletedAt: null }) : null;
        if (!member || !workspace) throw ApiError.NotFound("error-invitation-not-found");
        const name = await this.nameOf(userId);
        if (!accept) {
            await this.workspaceMemberService.deleteById(null, member._id);
            await this.activityLogService.record({
                workspaceId,
                actorId: userId,
                type: ActivityType.PERMISSION_GRANTED,
                target: `${name} từ chối lời mời vào workspace`,
            });
            return { declined: true };
        }
        await this.workspaceMemberService.updateById(null, member._id, {
            status: WorkspaceMemberStatus.ACTIVE,
            joinedAt: new Date(),
        });
        await this.activityLogService.record({
            workspaceId,
            actorId: userId,
            type: ActivityType.PERMISSION_GRANTED,
            target: `${name} tham gia workspace (${ROLE_LABEL[member.role] ?? member.role})`,
        });
        return { workspaceId, workspaceName: workspace.name, role: member.role };
    }

    /** Owner/Admin huỷ lời mời còn đang chờ. */
    async cancelInvitation(userId: string, workspaceId: string, targetUserId: string) {
        await this.permissionService.assert(userId, workspaceId, Permission.WORKSPACE_MEMBER_INVITE);
        const member = await this.workspaceMemberService.getOne(null, {
            workspaceId,
            userId: targetUserId,
            status: WorkspaceMemberStatus.INVITED,
        });
        if (!member) throw ApiError.NotFound("error-invitation-not-found");
        await this.workspaceMemberService.deleteById(null, member._id);
        await this.activityLogService.record({
            workspaceId,
            actorId: userId,
            type: ActivityType.PERMISSION_GRANTED,
            target: `Huỷ lời mời ${await this.nameOf(targetUserId)}`,
        });
        return { cancelled: true };
    }

    /**
     * Đổi vai trò hoặc vô hiệu hoá / mở lại một thành viên workspace. Không đụng tới
     * Owner và không tự sửa mình; liên quan tới Admin (đang là hoặc sắp là) cần quyền
     * quản lý Admin (Owner).
     */
    async updateWorkspaceMember(
        userId: string,
        workspaceId: string,
        targetUserId: string,
        patch: { role?: WorkspaceMemberRole; status?: WorkspaceMemberStatus },
    ) {
        await this.permissionService.assert(userId, workspaceId, Permission.WORKSPACE_MEMBER_MANAGE);
        if (targetUserId === userId) throw ApiError.Forbidden("error-forbidden");
        const member = await this.workspaceMemberService.getOne(null, { workspaceId, userId: targetUserId });
        if (!member) throw ApiError.NotFound("error-user-not-in-workspace");
        if (member.role === WorkspaceMemberRole.OWNER || patch.role === WorkspaceMemberRole.OWNER) {
            throw ApiError.BadRequest("error-role-invalid");
        }
        if (patch.status === WorkspaceMemberStatus.INVITED) throw ApiError.BadRequest("error-role-invalid");
        if (member.role === WorkspaceMemberRole.ADMIN || patch.role === WorkspaceMemberRole.ADMIN) {
            await this.permissionService.assert(userId, workspaceId, Permission.WORKSPACE_ADMIN_MANAGE);
        }
        const update: Record<string, unknown> = {};
        if (patch.role && patch.role !== member.role) update.role = patch.role;
        if (patch.status && patch.status !== member.status) update.status = patch.status;
        if (!Object.keys(update).length) return member;
        const updated = await this.workspaceMemberService.updateById(null, member._id, update as never);
        const name = await this.nameOf(targetUserId);
        await this.activityLogService.record({
            workspaceId,
            actorId: userId,
            type: ActivityType.PERMISSION_GRANTED,
            target: update.status
                ? `${name} → ${update.status === WorkspaceMemberStatus.DISABLED ? "Vô hiệu hoá" : "Hoạt động lại"} · Workspace`
                : `${name} → ${ROLE_LABEL[update.role as string] ?? update.role} · Workspace`,
        });
        return updated;
    }

    /**
     * Thêm (hoặc đổi vai trò) thành viên dự án. PM thêm được Member/Viewer;
     * gán vai trò PM cần quyền Owner/Admin workspace.
     */
    async addProjectMember(
        userId: string,
        projectId: string,
        input: { userId: string; role: ProjectMemberRole; discipline?: ProjectDiscipline | null },
    ) {
        const project = await this.projectService.getById(null, projectId);
        if (!project || project.deletedAt) throw ApiError.NotFound("error-project-not-found");
        await this.permissionService.assert(userId, project.workspaceId, Permission.PROJECT_MEMBER_MANAGE, {
            projectId,
        });
        if (input.role === ProjectMemberRole.PM) {
            await this.permissionService.assert(userId, project.workspaceId, Permission.PROJECT_PM_MANAGE);
        }
        const inWorkspace = await this.workspaceMemberService.getOne(null, {
            workspaceId: project.workspaceId,
            userId: input.userId,
            status: WorkspaceMemberStatus.ACTIVE,
        });
        if (!inWorkspace) throw ApiError.BadRequest("error-user-not-in-workspace");
        const existing = await this.projectMemberService.getOne(null, {
            workspaceId: project.workspaceId,
            projectId,
            userId: input.userId,
        });
        const patch = { role: input.role, discipline: input.discipline ?? undefined };
        if (!existing || existing.role !== input.role) {
            await this.activityLogService.record({
                workspaceId: project.workspaceId,
                actorId: userId,
                type: ActivityType.PERMISSION_GRANTED,
                target: `${await this.nameOf(input.userId)} → ${ROLE_LABEL[input.role] ?? input.role} · ${project.name}`,
                projectId,
            });
        }
        if (existing) return this.projectMemberService.updateById(null, existing._id, patch);
        return this.projectMemberService.create(null, {
            workspaceId: project.workspaceId,
            projectId,
            userId: input.userId,
            ...patch,
        });
    }

    /**
     * Sửa / xoá thành viên dự án là việc của người tạo dự án (Owner/Admin
     * workspace cũng làm được, để dự án không kẹt khi người tạo rời đi).
     */
    private async projectForOwner(userId: string, projectId: string) {
        const project = await this.projectService.getById(null, projectId);
        if (!project || project.deletedAt) throw ApiError.NotFound("error-project-not-found");
        if (project.createdById !== userId) {
            const admin = await this.permissionService.can(userId, project.workspaceId, Permission.PROJECT_PM_MANAGE);
            if (!admin) throw ApiError.Forbidden("error-project-owner-only");
        }
        return project;
    }

    /** Đổi quyền (PM/Member/Viewer) và vai trò chuyên môn của một thành viên dự án. */
    async updateProjectMember(
        userId: string,
        projectId: string,
        memberUserId: string,
        input: { role?: ProjectMemberRole; discipline?: ProjectDiscipline | null },
    ) {
        const project = await this.projectForOwner(userId, projectId);
        const member = await this.projectMemberService.getOne(null, {
            workspaceId: project.workspaceId,
            projectId,
            userId: memberUserId,
        });
        if (!member) throw ApiError.NotFound("error-project-member-not-found");
        // Người tạo dự án luôn giữ quyền quản lý dự án của mình.
        if (memberUserId === project.createdById && input.role && input.role !== ProjectMemberRole.PM) {
            throw ApiError.BadRequest("error-project-creator-locked");
        }
        if (input.role && input.role !== member.role) {
            await this.activityLogService.record({
                workspaceId: project.workspaceId,
                actorId: userId,
                type: ActivityType.PERMISSION_GRANTED,
                target: `${await this.nameOf(memberUserId)} → ${ROLE_LABEL[input.role] ?? input.role} · ${project.name}`,
                projectId,
            });
        }
        return this.projectMemberService.updateById(null, member._id, {
            ...(input.role ? { role: input.role } : {}),
            // null: bỏ vai trò chuyên môn.
            ...(input.discipline !== undefined ? { discipline: input.discipline } : {}),
        });
    }

    /** Xoá một thành viên khỏi dự án (task đã giao vẫn giữ nguyên). */
    async removeProjectMember(userId: string, projectId: string, memberUserId: string) {
        const project = await this.projectForOwner(userId, projectId);
        if (memberUserId === project.createdById) throw ApiError.BadRequest("error-project-creator-locked");
        const member = await this.projectMemberService.getOne(null, {
            workspaceId: project.workspaceId,
            projectId,
            userId: memberUserId,
        });
        if (!member) throw ApiError.NotFound("error-project-member-not-found");
        await this.activityLogService.record({
            workspaceId: project.workspaceId,
            actorId: userId,
            type: ActivityType.PERMISSION_GRANTED,
            target: `${await this.nameOf(memberUserId)} → rời dự án · ${project.name}`,
            projectId,
        });
        await this.projectMemberService.deleteById(null, member._id);
        return { removed: true };
    }

    /** Nhận lời mời qua email sau khi đã đăng nhập / đăng ký. */
    acceptInvite(userId: string, token: string) {
        return this.invitationService.accept(userId, token);
    }
}
