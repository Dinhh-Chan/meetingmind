import {
    BOT_ANSWER_INSUFFICIENT,
    formatBotAnswer,
    MAX_BOT_ANSWER,
    MAX_MEETING_CONTEXT,
    meetingContextText,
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

describe("meetingContextText", () => {
    it("nêu dự án, giờ Việt Nam, người dự kèm vai trò, agenda, việc đang mở; bỏ bot", () => {
        const text = meetingContextText({
            title: "Họp sprint 9",
            projectName: "Meetingmind",
            start: "2026-12-09T14:36:00.000Z",
            end: "2026-12-09T15:36:00.000Z",
            participants: [
                { name: "Administrator", role: "secretary" },
                { name: "My Hoàng" },
                { name: "MeetingMind Bot", role: "bot" },
            ],
            agenda: [{ title: "Chốt phạm vi sprint" }],
            openTasks: [
                {
                    title: "Quay video demo",
                    status: "in_progress",
                    assignee: "My Hoàng",
                    deadline: "2026-12-12T16:59:00.000Z",
                },
            ],
        });
        expect(text).toContain("Dự án: Meetingmind");
        expect(text).toContain(
            "Thời gian: 09/12/2026 21:36 – 09/12/2026 22:36",
        );
        expect(text).toContain(
            "Người tham dự: Administrator (thư ký), My Hoàng",
        );
        expect(text).not.toContain("MeetingMind Bot");
        expect(text).toContain("1. Chốt phạm vi sprint");
        expect(text).toContain(
            "- Quay video demo (đang làm, phụ trách: My Hoàng, hạn 12/12/2026)",
        );
    });

    it("không dự án, không agenda, cắt bớt khi quá dài", () => {
        const text = meetingContextText({
            title: "Họp nhanh",
            participants: [],
            agenda: [],
            openTasks: Array.from({ length: 400 }, (_, n) => ({
                title: `Việc số ${n} ${"x".repeat(40)}`,
                status: "todo",
            })),
        });
        expect(text).toContain("Dự án: không thuộc dự án nào");
        expect(text).toContain("Agenda: chưa có");
        expect(text).toContain("… và 385 việc khác");
        expect(text.length).toBeLessThanOrEqual(MAX_MEETING_CONTEXT);
    });
});
