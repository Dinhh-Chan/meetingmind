import {
    BOT_ANSWER_INSUFFICIENT,
    formatBotAnswer,
    MAX_BOT_ANSWER,
    MAX_MEETING_CONTEXT,
    liveNames,
    liveTranscript,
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
            "Người được mời (danh sách trên MeetingMind): Administrator (thư ký), My Hoàng",
        );
        expect(text).not.toContain("MeetingMind Bot");
        // Bot không gửi danh sách người có mặt: không bịa dòng đó.
        expect(text).not.toContain("Đang có mặt");
        expect(text).toContain("Trợ lý KHÔNG tự tạo, sửa, xoá công việc");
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

    it("nêu người đang có mặt (bỏ trùng) và lời thoại gần nhất, đánh dấu chưa duyệt", () => {
        const text = meetingContextText({
            title: "Họp sprint 9",
            participants: [{ name: "My Hoàng" }],
            present: ["My Hoàng", "Khách Lan", "My Hoàng", "  "],
            agenda: [],
            openTasks: [],
            recent: [
                {
                    atSec: 65,
                    speaker: "My Hoàng",
                    text: "Lan làm API đăng nhập,\nhạn thứ sáu",
                },
                { text: "   " },
                { atSec: 3725, text: "Ok chốt vậy" },
            ],
        });
        expect(text).toContain(
            "Đang có mặt trong phòng Meet (theo các ô bot nhìn thấy): My Hoàng, Khách Lan",
        );
        expect(text).toContain("CHƯA được duyệt");
        expect(text).toContain(
            "[01:05] My Hoàng: Lan làm API đăng nhập, hạn thứ sáu",
        );
        expect(text).toContain("[1:02:05] Ok chốt vậy");
        // Khả năng của trợ lý nằm trước lời thoại.
        expect(text.indexOf("Trợ lý MeetingMind")).toBeLessThan(
            text.indexOf("Lời thoại gần nhất"),
        );
    });

    it("gửi danh sách rỗng thì ghi chưa đọc được", () => {
        const text = meetingContextText({
            title: "Họp",
            participants: [],
            present: [],
            agenda: [],
            openTasks: [],
        });
        expect(text).toContain(
            "Đang có mặt trong phòng Meet (theo các ô bot nhìn thấy): chưa đọc được",
        );
        expect(text).not.toContain("Lời thoại gần nhất");
    });

    it("lời thoại dài: giữ câu mới nhất, không vượt giới hạn", () => {
        const recent = Array.from({ length: 200 }, (_, n) => ({
            atSec: n * 10,
            speaker: "A",
            text: `Câu số ${n} ${"y".repeat(200)}`,
        }));
        const text = meetingContextText({
            title: "Họp",
            participants: [],
            agenda: [],
            openTasks: [],
            recent,
        });
        expect(text.length).toBeLessThanOrEqual(MAX_MEETING_CONTEXT);
        expect(text).toContain("Câu số 199 ");
        expect(text).not.toContain("Câu số 0 ");
        expect(text).toContain("Trợ lý KHÔNG");
    });
});

describe("liveNames / liveTranscript", () => {
    it("bỏ giá trị sai kiểu từ bot", () => {
        expect(liveNames(undefined)).toBeUndefined();
        expect(liveNames(["An", 3, "", null, "Bình"])).toEqual(["An", "Bình"]);
        expect(
            liveTranscript([
                { text: "xin chào", speaker: "An", atSec: 1 },
                { text: 5 },
                "chuỗi",
                { text: "ok", speaker: 7, atSec: "1" },
            ]),
        ).toEqual([
            { text: "xin chào", speaker: "An", atSec: 1 },
            { text: "ok", speaker: undefined, atSec: undefined },
        ]);
        expect(liveTranscript("x")).toEqual([]);
    });
});
