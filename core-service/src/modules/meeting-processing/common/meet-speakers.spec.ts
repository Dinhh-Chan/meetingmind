import { matchMeetSpeakers } from "./meet-speakers";

const seg = (speakerLabel: string, startS: number, endS: number) => ({
    speakerLabel,
    startMs: startS * 1000,
    endMs: endS * 1000,
});
const turn = (name: string, startS: number, endS: number) => ({
    name,
    startMs: startS * 1000,
    endMs: endS * 1000,
});

describe("matchMeetSpeakers", () => {
    it("ghép nhãn với người nói trùng giờ nhiều nhất, một người có thể ứng với nhiều nhãn", () => {
        const result = matchMeetSpeakers(
            [
                seg("Người nói 1", 0, 10),
                seg("Người nói 2", 12, 20),
                seg("Người nói 1", 22, 30),
                seg("Người nói 3", 31, 36),
            ],
            [
                turn("Trường Giang Nguyễn", 0, 10.5),
                turn("My Hoàng", 11.8, 20.2),
                turn("Trường Giang Nguyễn", 21.5, 30),
                turn("My Hoàng", 30.8, 36),
            ],
        );
        expect(result.get("Người nói 1")).toEqual({
            name: "Trường Giang Nguyễn",
            share: 1,
        });
        expect(result.get("Người nói 2")?.name).toBe("My Hoàng");
        expect(result.get("Người nói 3")?.name).toBe("My Hoàng");
    });

    it("không đoán khi hai người ngang nhau, quá ít thời gian, hoặc không có dòng thời gian", () => {
        const segments = [
            seg("Người nói 1", 0, 10),
            seg("Người nói 2", 20, 22),
        ];
        const result = matchMeetSpeakers(segments, [
            turn("An", 0, 5),
            turn("Bình", 5, 10),
            turn("An", 20, 22),
        ]);
        expect(result.has("Người nói 1")).toBe(false); // 50/50
        expect(result.has("Người nói 2")).toBe(false); // chỉ 2 s
        expect(matchMeetSpeakers(segments, undefined).size).toBe(0);
        expect(matchMeetSpeakers(segments, [turn(" ", 0, 10)]).size).toBe(0);
    });

    it("nhãn chỉ trùng một phần nhỏ với một người thì chưa tin", () => {
        const result = matchMeetSpeakers(
            [seg("Người nói 1", 0, 10)],
            [turn("An", 0, 4)],
        );
        // An trùng 4/10 s: dưới 50% nên chưa đủ tin.
        expect(result.size).toBe(0);
    });

    it("bỏ tên là chữ của icon Meet (bot cũ đọc nhầm)", () => {
        const result = matchMeetSpeakers(
            [seg("Người nói 1", 0, 10), seg("Người nói 2", 10, 20)],
            [turn("keep_outline", 0, 10), turn("Dinh Tran", 10, 20)],
        );
        expect(result.has("Người nói 1")).toBe(false);
        expect(result.get("Người nói 2")?.name).toBe("Dinh Tran");
    });
});
