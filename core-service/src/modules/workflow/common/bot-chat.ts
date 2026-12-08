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
