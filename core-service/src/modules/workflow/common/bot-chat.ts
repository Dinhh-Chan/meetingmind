/**
 * Câu trả lời của bot trong khung chat Google Meet: chữ thuần (chat Meet không
 * hiện markdown), ngắn, kèm tên nguồn để người trong phòng biết lấy từ đâu.
 */

/** Chat Meet chỉ hiện gọn vài tin; bot-worker chia tin dài, ở đây chặn tổng độ dài. */
export const MAX_BOT_ANSWER = 1200;
const MAX_SOURCES = 3;

export const BOT_ANSWER_INSUFFICIENT =
    "Mình chưa tìm thấy thông tin này trong tài liệu và các cuộc họp của dự án.";
export const BOT_ANSWER_NO_ACCESS =
    "Người mời bot chưa có quyền hỏi đáp tài liệu của dự án này nên mình chưa trả lời được.";
export const BOT_ANSWER_UNAVAILABLE =
    "Mình đang gặp sự cố khi tra tài liệu, bạn thử lại sau ít phút nhé.";

export interface BotAnswerSource {
    meetingTitle?: string;
    meetingDate?: string;
}

/** dd/mm theo giờ Việt Nam. */
function shortDate(iso?: string) {
    if (!iso) return "";
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return "";
    const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Ho_Chi_Minh",
        day: "2-digit",
        month: "2-digit",
    }).formatToParts(date);
    const get = (type: string) => parts.find((x) => x.type === type)?.value;
    return `${get("day")}/${get("month")}`;
}

/** Bỏ định dạng markdown và dấu trích dẫn [n] (nguồn ghi riêng ở cuối). */
export function plainText(text: string) {
    return text
        .replace(/\s*\[\d+(?:\s*,\s*\d+)*\]/g, "")
        .replace(/\*\*(.+?)\*\*/g, "$1")
        .replace(/__(.+?)__/g, "$1")
        .replace(/^#{1,6}\s+/gm, "")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

export function formatBotAnswer(res: {
    answer: string;
    list?: string[];
    insufficient: boolean;
    citations: BotAnswerSource[];
}): string {
    if (res.insufficient || !res.answer?.trim()) return BOT_ANSWER_INSUFFICIENT;
    const parts = [plainText(res.answer)];
    if (res.list?.length) {
        parts.push(res.list.map((item) => `- ${plainText(item)}`).join("\n"));
    }
    const sources = [
        ...new Set(
            res.citations
                .filter((c) => c.meetingTitle)
                .map((c) => {
                    const day = shortDate(c.meetingDate);
                    return day ? `${c.meetingTitle} (${day})` : c.meetingTitle;
                }),
        ),
    ].slice(0, MAX_SOURCES);
    let body = parts.join("\n");
    const footer = sources.length ? `\nNguồn: ${sources.join("; ")}` : "";
    const room = MAX_BOT_ANSWER - footer.length;
    if (body.length > room) body = `${body.slice(0, room - 1).trimEnd()}…`;
    return body + footer;
}

/* ------------------------------------------- cuộc họp đang diễn ra */

/** Giới hạn của ai-service cho nguồn "cuộc họp đang diễn ra". */
export const MAX_MEETING_CONTEXT = 8000;
const MAX_CONTEXT_TASKS = 15;

const ROLE_LABEL: Record<string, string> = {
    host: "chủ trì",
    secretary: "thư ký",
    presenter: "trình bày",
    approver: "người duyệt",
    participant: "tham dự",
};
const TASK_STATUS_LABEL: Record<string, string> = {
    todo: "cần làm",
    in_progress: "đang làm",
    blocked: "bị chặn",
};

export interface MeetingContextInput {
    title: string;
    description?: string;
    projectName?: string;
    projectDescription?: string;
    start?: Date | string;
    end?: Date | string;
    participants: { name: string; role?: string }[];
    agenda: { title: string }[];
    openTasks: {
        title: string;
        status: string;
        assignee?: string;
        deadline?: Date | string;
    }[];
}

/** dd/mm/yyyy HH:mm theo giờ Việt Nam. */
function dateTime(value?: Date | string) {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Ho_Chi_Minh",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
    }).formatToParts(date);
    const get = (type: string) => parts.find((x) => x.type === type)?.value;
    return `${get("day")}/${get("month")}/${get("year")} ${get("hour")}:${get("minute")}`;
}

/**
 * Thông tin cuộc họp bot đang ghi, gửi kèm câu hỏi để AI trả lời được câu về
 * chính cuộc họp ("đang họp dự án gì", "ai đang dự", "hôm nay bàn gì"): cuộc
 * họp đang diễn ra chưa có transcript hay biên bản nào được lập chỉ mục.
 */
export function meetingContextText(i: MeetingContextInput): string {
    const lines: string[] = [];
    lines.push(`Dự án: ${i.projectName?.trim() || "không thuộc dự án nào"}`);
    if (i.projectDescription?.trim())
        lines.push(`Mô tả dự án: ${i.projectDescription.trim()}`);
    lines.push(`Cuộc họp: ${i.title}`);
    if (i.description?.trim())
        lines.push(`Mô tả cuộc họp: ${i.description.trim()}`);
    const start = dateTime(i.start);
    const end = dateTime(i.end);
    if (start) lines.push(`Thời gian: ${start}${end ? ` – ${end}` : ""}`);

    const people = i.participants
        .filter((p) => p.name?.trim() && p.role !== "bot")
        .map((p) => {
            const role = p.role ? ROLE_LABEL[p.role] : undefined;
            return role ? `${p.name.trim()} (${role})` : p.name.trim();
        });
    lines.push(
        `Người tham dự: ${people.length ? people.join(", ") : "chưa có danh sách"}`,
    );

    if (i.agenda.length) {
        lines.push("Agenda:");
        i.agenda.forEach((a, n) => lines.push(`${n + 1}. ${a.title}`));
    } else {
        lines.push("Agenda: chưa có");
    }

    const tasks = i.openTasks.slice(0, MAX_CONTEXT_TASKS);
    if (tasks.length) {
        lines.push("Công việc đang mở của dự án:");
        for (const t of tasks) {
            const extra = [
                TASK_STATUS_LABEL[t.status] ?? t.status,
                t.assignee ? `phụ trách: ${t.assignee}` : "",
                dateTime(t.deadline)
                    ? `hạn ${dateTime(t.deadline).slice(0, 10)}`
                    : "",
            ].filter(Boolean);
            lines.push(`- ${t.title} (${extra.join(", ")})`);
        }
        if (i.openTasks.length > tasks.length)
            lines.push(`… và ${i.openTasks.length - tasks.length} việc khác`);
    }
    const text = lines.join("\n");
    return text.length > MAX_MEETING_CONTEXT
        ? `${text.slice(0, MAX_MEETING_CONTEXT - 1)}…`
        : text;
}
