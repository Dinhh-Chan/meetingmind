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

/** Lời thoại gần nhất bot nghe được trong phòng (máy chép, chưa ai duyệt). */
export interface LiveUtterance {
    /** Giây tính từ lúc bot bắt đầu nghe. */
    atSec?: number;
    speaker?: string;
    text: string;
}

/**
 * Bot làm được gì: để AI trả lời câu "bạn làm được gì", và nói rõ việc bot
 * KHÔNG làm (tạo/sửa task…) thay vì để người hỏi tưởng lệnh đã được thực hiện.
 */
export const BOT_CAPABILITIES = [
    "Trợ lý MeetingMind trong cuộc họp này làm được:",
    "- Ghi âm cuộc họp.",
    '- Trả lời câu hỏi qua khung chat Meet hoặc bằng giọng nói (bắt đầu câu bằng "Trợ lý ơi"): về cuộc họp đang diễn ra (dự án, agenda, người được mời, người đang có mặt, những gì vừa được nói), về các cuộc họp trước và tài liệu của dự án, kèm nguồn.',
    '- Chào hỏi, chúc, cảm ơn, giới thiệu bản thân khi được nhờ (ví dụ "Trợ lý ơi, chào thầy cô đi", "Trợ lý ơi, chúc mọi người buổi họp vui vẻ").',
    "- Sau cuộc họp: chép lời có tách người nói, viết biên bản, đề xuất công việc (người làm, hạn) gắn với câu nói gốc để PM duyệt; việc đã duyệt lên bảng Kanban và đồng bộ Trello, Telegram.",
    "Trợ lý KHÔNG tự tạo, sửa, xoá công việc, không gửi email, không đổi lịch họp hay mời thêm người. Muốn giao việc thì nói rõ trong cuộc họp ai làm gì, hạn khi nào; sau buổi họp AI sẽ đề xuất để PM duyệt.",
].join("\n");

const MAX_PRESENT = 50;
const MAX_UTTERANCE = 500;

/** Số dòng lời thoại tối đa nhận từ bot (bot đã cắt trước, đây là chặn thêm). */
const MAX_LIVE_LINES = 200;

/**
 * Danh sách tên từ bot-worker (tin qua hàng đợi nội bộ nhưng vẫn là dữ liệu
 * đọc từ trang Meet): chỉ giữ chuỗi, bỏ rỗng. undefined khi bot không gửi, để
 * phân biệt với "gửi nhưng chưa đọc được ai".
 */
export function liveNames(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) return undefined;
    return value
        .filter((n): n is string => typeof n === "string" && !!n.trim())
        .slice(0, MAX_PRESENT * 2);
}

export function liveTranscript(value: unknown): LiveUtterance[] {
    if (!Array.isArray(value)) return [];
    const out: LiveUtterance[] = [];
    for (const raw of value.slice(-MAX_LIVE_LINES)) {
        if (!raw || typeof raw !== "object") continue;
        const u = raw as Record<string, unknown>;
        if (typeof u.text !== "string" || !u.text.trim()) continue;
        out.push({
            text: u.text,
            speaker: typeof u.speaker === "string" ? u.speaker : undefined,
            atSec: typeof u.atSec === "number" ? u.atSec : undefined,
        });
    }
    return out;
}

export interface MeetingContextInput {
    title: string;
    description?: string;
    projectName?: string;
    projectDescription?: string;
    start?: Date | string;
    end?: Date | string;
    participants: { name: string; role?: string }[];
    /** Tên đang hiện trong các ô của phòng Meet (bot đọc), không gồm bot. */
    present?: string[];
    agenda: { title: string }[];
    openTasks: {
        title: string;
        status: string;
        assignee?: string;
        deadline?: Date | string;
    }[];
    /** Lời thoại gần nhất, cũ trước mới sau. */
    recent?: LiveUtterance[];
}

/** mm:ss (hoặc h:mm:ss) từ số giây. */
function clock(sec: number) {
    const s = Math.max(0, Math.floor(sec));
    const h = Math.floor(s / 3600);
    const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
    const ss = String(s % 60).padStart(2, "0");
    return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Một dòng gọn, bỏ ký tự xuống dòng để không giả được dòng tiêu đề khác. */
function oneLine(text: string | undefined, max: number) {
    return (text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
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
        `Người được mời (danh sách trên MeetingMind): ${people.length ? people.join(", ") : "chưa có danh sách"}`,
    );
    if (i.present) {
        const here = [
            ...new Set(i.present.map((n) => oneLine(n, 80)).filter(Boolean)),
        ];
        const shown = here.slice(0, MAX_PRESENT);
        lines.push(
            `Đang có mặt trong phòng Meet (theo các ô bot nhìn thấy): ${
                shown.length
                    ? shown.join(", ") +
                      (here.length > shown.length
                          ? ` và ${here.length - shown.length} người khác`
                          : "")
                    : "chưa đọc được"
            }`,
        );
    }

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
    lines.push(BOT_CAPABILITIES);

    let text = lines.join("\n");
    if (text.length > MAX_MEETING_CONTEXT - 1)
        text = `${text.slice(0, MAX_MEETING_CONTEXT - 1)}…`;

    // Lời thoại để cuối, lấy từ câu mới nhất ngược lên cho vừa chỗ còn lại.
    const header =
        "Lời thoại gần nhất trong cuộc họp (máy chép tự động, có thể sai chữ; việc được giao ở đây CHƯA được duyệt thành công việc chính thức):";
    const said: string[] = [];
    let room = MAX_MEETING_CONTEXT - text.length - header.length - 2;
    for (const u of [...(i.recent ?? [])].reverse()) {
        const body = oneLine(u.text, MAX_UTTERANCE);
        if (!body) continue;
        const who = oneLine(u.speaker, 80);
        const at =
            typeof u.atSec === "number" && Number.isFinite(u.atSec)
                ? `[${clock(u.atSec)}] `
                : "";
        const line = `${at}${who ? `${who}: ` : ""}${body}`;
        if (line.length + 1 > room) break;
        said.unshift(line);
        room -= line.length + 1;
    }
    if (said.length) text += `\n${header}\n${said.join("\n")}`;
    return text;
}
