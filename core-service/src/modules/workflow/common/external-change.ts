import { ActionItemStatus } from "@module/action-item/common/constant";
import { ActionItem } from "@module/action-item/entities/action-item.entity";
import { TaskExternalChangedPayload } from "@module/messaging/common/constant";

/**
 * Áp thay đổi từ thẻ Trello vào task (đồng bộ chiều Trello → MeetingMind).
 *
 * Hai bên cùng sửa được một task nên dùng luật "ai sửa sau thắng" theo mốc thời
 * gian: task đã sửa trong MeetingMind sau lần sửa thẻ thì bỏ qua thay đổi của thẻ
 * (lát nữa chiều ngược lại sẽ ghi đè thẻ). Thay đổi trùng giá trị hiện có — ví dụ
 * tiếng vọng của chính lần MeetingMind cập nhật thẻ — không sinh bản ghi nào, nên
 * hai chiều không đẩy qua đẩy lại mãi.
 */

export interface ExternalPatch {
    title?: string;
    status?: ActionItemStatus;
    deadline?: Date | null;
    deadlineNeedsConfirm?: boolean;
}

/** updatedAt do Sequelize ghi (timestamps), entity không khai báo. */
export type TaskState = Pick<ActionItem, "title" | "status" | "deadline"> & {
    updatedAt?: Date | string;
};

const STATUSES = new Set<string>(Object.values(ActionItemStatus));
/** Cột title là VARCHAR(255). */
const MAX_TITLE = 255;

const dayOf = (d: Date | string | null | undefined) =>
    d ? new Date(d).toISOString().slice(0, 10) : null;

/** Task đã được sửa trong MeetingMind sau thay đổi bên ngoài này. */
export function isStale(task: TaskState, changedAt: string): boolean {
    const external = new Date(changedAt).getTime();
    const local = task.updatedAt ? new Date(task.updatedAt).getTime() : 0;
    return Number.isFinite(external) && local > external;
}

/** Các trường cần ghi; null khi thẻ không khác gì task. */
export function externalPatch(
    task: TaskState,
    changes: TaskExternalChangedPayload["changes"],
): ExternalPatch | null {
    const patch: ExternalPatch = {};
    const title = changes.title?.trim().slice(0, MAX_TITLE);
    if (title && title !== task.title) patch.title = title;

    if (
        changes.status &&
        STATUSES.has(changes.status) &&
        changes.status !== task.status
    ) {
        patch.status = changes.status as ActionItemStatus;
    }

    if (changes.deadline !== undefined) {
        const next = changes.deadline ? new Date(changes.deadline) : null;
        const valid = next === null || !Number.isNaN(next.getTime());
        if (valid && dayOf(next) !== dayOf(task.deadline)) {
            patch.deadline = next;
            // Ngày đặt trên thẻ là ngày đã chốt, không còn là câu gốc cần xác nhận.
            if (next) patch.deadlineNeedsConfirm = false;
        }
    }
    return Object.keys(patch).length ? patch : null;
}

const STATUS_LABEL: Record<string, string> = {
    todo: "Todo",
    in_progress: "In Progress",
    blocked: "Blocked",
    done: "Done",
};

/** Mô tả cho nhật ký hoạt động, ví dụ "Viết báo cáo: trạng thái → Done; hạn → 20/12/2026 (Trello, Minh)". */
export function describeExternalChange(
    title: string,
    patch: ExternalPatch,
    actor?: string,
): string {
    const parts: string[] = [];
    if (patch.title) parts.push(`đổi tên`);
    if (patch.status)
        parts.push(
            `trạng thái → ${STATUS_LABEL[patch.status] ?? patch.status}`,
        );
    if (patch.deadline !== undefined) {
        parts.push(
            patch.deadline
                ? `hạn → ${patch.deadline.toISOString().slice(0, 10).split("-").reverse().join("/")}`
                : "bỏ hạn",
        );
    }
    const source = actor ? `Trello, ${actor}` : "Trello";
    return `${title}: ${parts.join("; ")} (${source})`;
}
