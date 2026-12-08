import {
    BOT_ANSWER_INSUFFICIENT,
    formatBotAnswer,
    MAX_BOT_ANSWER,
    plainText,
} from "./bot-chat";

describe("plainText", () => {
    it("bỏ dấu trích dẫn và định dạng markdown", () => {
        expect(
            plainText(
                "Nhóm chốt **PostgreSQL** [1], hạn `20/12` [2, 3].\n\n\n## Ghi chú",
            ),
        ).toBe("Nhóm chốt PostgreSQL, hạn 20/12.\n\nGhi chú");
    });
});

describe("formatBotAnswer", () => {
    it("thiếu thông tin thì nói rõ, không bịa", () => {
        expect(
            formatBotAnswer({ answer: "x", insufficient: true, citations: [] }),
        ).toBe(BOT_ANSWER_INSUFFICIENT);
        expect(
            formatBotAnswer({
                answer: "  ",
                insufficient: false,
                citations: [],
            }),
        ).toBe(BOT_ANSWER_INSUFFICIENT);
    });

    it("kèm danh sách và tối đa 3 nguồn không trùng, ngày theo giờ Việt Nam", () => {
        const text = formatBotAnswer({
            answer: "Có ba việc [1]:",
            list: ["Viết **báo cáo** [2]", "Sửa giao diện"],
            insufficient: false,
            citations: [
                {
                    meetingTitle: "Họp tuần",
                    meetingDate: "2026-12-02T18:00:00.000Z",
                },
                {
                    meetingTitle: "Họp tuần",
                    meetingDate: "2026-12-02T18:00:00.000Z",
                },
                { meetingTitle: "Kickoff" },
                {
                    meetingTitle: "Demo",
                    meetingDate: "2026-11-20T03:00:00.000Z",
                },
                {
                    meetingTitle: "Thừa",
                    meetingDate: "2026-11-21T03:00:00.000Z",
                },
            ],
        });
        expect(text).toBe(
            "Có ba việc:\n- Viết báo cáo\n- Sửa giao diện\nNguồn: Họp tuần (03/12); Kickoff; Demo (20/11)",
        );
    });

    it("câu trả lời quá dài thì cắt nhưng giữ dòng nguồn", () => {
        const text = formatBotAnswer({
            answer: "a".repeat(5000),
            insufficient: false,
            citations: [{ meetingTitle: "Họp tuần" }],
        });
        expect(text.length).toBeLessThanOrEqual(MAX_BOT_ANSWER);
        expect(text.endsWith("…\nNguồn: Họp tuần")).toBe(true);
    });
});
