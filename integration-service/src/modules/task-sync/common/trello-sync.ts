import {
    TaskExternalChangedPayload,
    TaskUpdatedPayload,
} from "@module/messaging/common/constant";
import { priorityLabel } from "./format";

/**
 * Đồng bộ hai chiều với Trello: cột trên board ↔ trạng thái task, tên thẻ ↔ tên
 * task, ngày hạn ↔ hạn task. Các hàm ở đây thuần (không gọi API) để test được.
 */

export type TaskStatus = "todo" | "in_progress" | "blocked" | "done";

export const TASK_STATUSES: TaskStatus[] = [
    "todo",
    "in_progress",
    "blocked",
    "done",
];

/**
 * Tên list tạo thêm trên board khi chưa có, trùng tên cột Task board của
 * MeetingMind. Cột "todo" là list nhận thẻ mới (TRELLO_LIST_ID / TRELLO_LIST_NAME).
 */
export const STATUS_LIST_NAMES: Record<Exclude<TaskStatus, "todo">, string> = {
    in_progress: "In Progress",
    blocked: "Blocked",
    done: "Done",
};

/** Tên list sẵn có trên board được coi là cột của trạng thái đó. */
const LIST_ALIASES: Record<TaskStatus, string[]> = {
    todo: ["todo", "to do", "cần làm", "việc cần làm"],
    in_progress: ["in progress", "doing", "đang làm", "đang thực hiện"],
    blocked: ["blocked", "bị chặn", "đang bị chặn", "vướng"],
    done: ["done", "hoàn thành", "đã xong", "xong", "đã hoàn thành"],
};

/** Ngày hạn tính theo giờ Việt Nam, như lúc hiển thị trong MeetingMind. */
const DEADLINE_TIMEZONE = "Asia/Ho_Chi_Minh";

const normalize = (name: string) =>
    name.normalize("NFC").trim().toLowerCase().replace(/\s+/g, " ");

export interface TrelloListRef {
    id: string;
    name: string;
}

/**
 * Cột của từng trạng thái trên board: "todo" là list nhận thẻ, còn lại tìm theo
 * tên (không phân biệt hoa thường). Trạng thái chưa có list thì để trống.
 */
export function matchStatusLists(
    lists: TrelloListRef[],
    intakeListId: string,
): Partial<Record<TaskStatus, string>> {
    const found: Partial<Record<TaskStatus, string>> = { todo: intakeListId };
    for (const status of TASK_STATUSES) {
        if (found[status]) {
            continue;
        }
        const aliases = new Set(
            [
                ...LIST_ALIASES[status],
                STATUS_LIST_NAMES[status as keyof typeof STATUS_LIST_NAMES],
            ]
                .filter(Boolean)
                .map(normalize),
        );
        const list = lists.find(
            (l) => l.id !== intakeListId && aliases.has(normalize(l.name)),
        );
        if (list) {
            found[status] = list.id;
        }
    }
    return found;
}

/** Trạng thái ứng với một list; list khác (list riêng của nhóm) thì không đổi trạng thái. */
export function statusOfList(
    lists: Partial<Record<TaskStatus, string>>,
    listId: string | undefined,
): TaskStatus | undefined {
    return TASK_STATUSES.find((s) => listId && lists[s] === listId);
}

/** Ngày (yyyy-mm-dd) theo giờ Việt Nam của một mốc thời gian. */
export function localDay(value: string | Date | null | undefined) {
    if (!value) {
        return null;
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
        return null;
    }
    // en-CA in ra dạng yyyy-mm-dd.
    return new Intl.DateTimeFormat("en-CA", {
        timeZone: DEADLINE_TIMEZONE,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).format(date);
}

/**
 * Hạn của task từ ngày hạn của thẻ: MeetingMind lưu hạn theo ngày (nửa đêm UTC,
 * như giao diện gửi "yyyy-mm-dd"), Trello lưu giờ cụ thể. Lấy ngày theo giờ Việt
 * Nam để thẻ hạn 6 giờ sáng không bị lùi một ngày.
 */
export function deadlineFromDue(due: string | null | undefined) {
    const day = localDay(due);
    return day ? `${day}T00:00:00.000Z` : null;
}

const DESCRIPTION_FIELDS = {
    assignee: "**Người thực hiện:**",
    deadline: "**Hạn:**",
    priority: "**Ưu tiên:**",
};

/** dd/mm/yyyy theo giờ Việt Nam. */
const displayDay = (deadline: string | null) =>
    localDay(deadline)?.split("-").reverse().join("/");

/**
 * Cập nhật các dòng thông tin MeetingMind ghi trong mô tả thẻ (người thực hiện,
 * hạn, ưu tiên); phần người dùng tự viết thêm giữ nguyên. Dòng đã bị xoá thì thôi.
 */
export function patchDescription(
    desc: string | undefined,
    task: TaskUpdatedPayload["task"],
): string {
    const values = {
        assignee: task.assigneeName || "Chưa giao",
        deadline: displayDay(task.deadline) ?? "Chưa có",
        priority: priorityLabel(task.priority),
    };
    return (desc ?? "")
        .split("\n")
        .map((line) => {
            for (const [key, label] of Object.entries(DESCRIPTION_FIELDS)) {
                if (line.startsWith(label)) {
                    return `${label} ${values[key as keyof typeof values]}`;
                }
            }
            return line;
        })
        .join("\n");
}

export interface TrelloCardState {
    id: string;
    name: string;
    desc?: string;
    due?: string | null;
    dueComplete?: boolean;
    idList?: string;
    closed?: boolean;
}

/** Thay đổi cần gửi Trello để thẻ khớp task; rỗng khi thẻ đã đúng. */
export function cardUpdate(
    card: TrelloCardState,
    payload: TaskUpdatedPayload,
    lists: Partial<Record<TaskStatus, string>>,
): Record<string, unknown> {
    const { task } = payload;
    const update: Record<string, unknown> = {};
    if (payload.deleted) {
        return card.closed ? {} : { closed: true };
    }
    if (task.title && task.title !== card.name) {
        update.name = task.title;
    }
    const listId = lists[task.status as TaskStatus];
    if (listId && listId !== card.idList) {
        update.idList = listId;
        update.pos = "top";
    }
    if (localDay(task.deadline) !== localDay(card.due)) {
        update.due = task.deadline ?? null;
    }
    const desc = patchDescription(card.desc, task);
    if (desc !== (card.desc ?? "")) {
        update.desc = desc;
    }
    return update;
}

/** Trường của thẻ mà một hành động updateCard đã đổi (Trello ghi giá trị cũ ở data.old). */
type CardField = "name" | "idList" | "due" | "dueComplete";

const WATCHED: CardField[] = ["name", "idList", "due", "dueComplete"];

export interface TrelloAction {
    id: string;
    type: string;
    date: string;
    data?: {
        card?: { id?: string };
        old?: Record<string, unknown>;
    };
    memberCreator?: { fullName?: string; username?: string };
}

export interface CardActivity {
    fields: Set<CardField>;
    /** Lần đổi mới nhất. */
    changedAt: string;
    actor?: string;
}

/** Gom các hành động updateCard theo thẻ: trường nào đã đổi, lần mới nhất lúc nào, ai đổi. */
export function collectCardChanges(
    actions: TrelloAction[],
): Map<string, CardActivity> {
    const cards = new Map<string, CardActivity>();
    for (const action of actions) {
        const cardId = action.data?.card?.id;
        if (action.type !== "updateCard" || !cardId) {
            continue;
        }
        const fields = WATCHED.filter((f) => f in (action.data?.old ?? {}));
        if (!fields.length) {
            continue;
        }
        const entry = cards.get(cardId) ?? {
            fields: new Set<CardField>(),
            changedAt: action.date,
        };
        fields.forEach((f) => entry.fields.add(f));
        if (action.date >= entry.changedAt) {
            entry.changedAt = action.date;
            entry.actor =
                action.memberCreator?.fullName ||
                action.memberCreator?.username ||
                entry.actor;
        }
        cards.set(cardId, entry);
    }
    return cards;
}

/** Giá trị hiện tại của thẻ cho các trường đã đổi, dạng task của MeetingMind. */
export function changesFromCard(
    card: TrelloCardState,
    fields: Set<CardField>,
    lists: Partial<Record<TaskStatus, string>>,
): TaskExternalChangedPayload["changes"] {
    const changes: TaskExternalChangedPayload["changes"] = {};
    if (fields.has("name") && card.name?.trim()) {
        changes.title = card.name.trim();
    }
    const status = fields.has("idList")
        ? statusOfList(lists, card.idList)
        : undefined;
    if (status) {
        changes.status = status;
    } else if (fields.has("dueComplete") && card.dueComplete) {
        // Tích "hoàn thành" ở ngày hạn mà không kéo thẻ: coi như xong.
        changes.status = "done";
    }
    if (fields.has("due")) {
        changes.deadline = deadlineFromDue(card.due);
    }
    return changes;
}
