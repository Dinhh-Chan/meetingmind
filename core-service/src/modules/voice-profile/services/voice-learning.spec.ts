jest.mock("p-limit", () => ({ __esModule: true, default: () => (fn: () => unknown) => fn() }));

import { VoiceProfileStatus } from "../common/constant";
import { VoiceProfile } from "../entities/voice-profile.entity";
import { VOICE_MAX_LEARNED, VoiceProfileService } from "./voice-profile.service";

const MODEL = "sherpa-onnx/test.onnx";

/** Kho hồ sơ giọng trong bộ nhớ, đủ cho các hàm học giọng dùng. */
function makeService(profiles: VoiceProfile[]) {
    const rows = profiles.map((p) => ({ ...p }));
    const repo = {
        getMany: async (filter: { userId?: { $in: string[] } }) =>
            rows
                .filter((r) => !filter?.userId || filter.userId.$in.includes(r.userId))
                .map((r) => ({ ...r, learnedVoices: r.learnedVoices ? [...r.learnedVoices] : r.learnedVoices })),
        getOne: async (filter: { userId: string }) => rows.find((r) => r.userId === filter.userId) ?? null,
        updateById: async (id: string, data: Partial<VoiceProfile>) => {
            const row = rows.find((r) => r._id === id);
            Object.assign(row, data);
            return row;
        },
    };
    const service = new VoiceProfileService(repo as never, {} as never, {} as never);
    return { service, rows };
}

const profile = (userId: string, embedding: number[], extra: Partial<VoiceProfile> = {}): VoiceProfile =>
    ({
        _id: `p-${userId}`,
        userId,
        embedding,
        model: MODEL,
        sampleCount: 3,
        seconds: 10,
        consentAt: new Date(),
        status: VoiceProfileStatus.APPROVED,
        ...extra,
    }) as VoiceProfile;

const learn = (
    service: VoiceProfileService,
    userId: string | null,
    embedding: number[],
    extra: Partial<Parameters<VoiceProfileService["learnFromMeeting"]>[0]> = {},
) =>
    service.learnFromMeeting({
        userId,
        meetingId: "m1",
        transcriptVersionId: "v1",
        speakerLabel: "Người nói 1",
        embedding,
        model: MODEL,
        seconds: 20,
        source: "meet",
        ...extra,
    });

describe("Học giọng từ cuộc họp", () => {
    // My: mẫu đọc [1,0,0,0]; giọng của My qua Meet lệch kênh: [0.6,0.8,0,0] (cosine 0,6).
    const my = () => profile("my", [1, 0, 0, 0]);
    const dinh = () => profile("dinh", [0, 0, 1, 0]);
    const myInMeet = [0.6, 0.8, 0, 0];

    it("học tâm giọng khi xác nhận đúng người có hồ sơ đã duyệt, và dùng nó khi ghép giọng", async () => {
        const { service, rows } = makeService([my(), dinh()]);

        await expect(learn(service, "my", myInMeet)).resolves.toEqual({ learned: true });

        const mine = rows.find((r) => r.userId === "my");
        expect(mine.learnedVoices).toHaveLength(1);
        expect(mine.learnedVoices[0]).toMatchObject({ meetingId: "m1", source: "meet", seconds: 20 });
        const vectors = await service.profilesFor(["my", "dinh"]);
        expect(vectors.filter((v) => v.userId === "my")).toHaveLength(2);
        // Lần sau giọng My qua Meet khớp gần như tuyệt đối nhờ bản đã học.
        await expect(service.matchMany({ "Người nói 2": myInMeet }, ["my", "dinh"])).resolves.toEqual({
            "Người nói 2": { userId: "my", score: 1 },
        });
    });

    it("không học khi giọng giống người khác hơn hẳn (gắn nhầm tên)", async () => {
        const { service, rows } = makeService([my(), dinh()]);

        const result = await learn(service, "my", [0.2, 0, 0.98, 0]);

        expect(result).toEqual({ learned: false, reason: "closer-to-other" });
        expect(rows.find((r) => r.userId === "my").learnedVoices).toBeUndefined();
    });

    it("đổi người cho nhãn thì gỡ bản đã học khỏi hồ sơ cũ; bỏ gắn tên cũng gỡ", async () => {
        // Giọng giống cả hai gần ngang nhau (0,60 và 0,64): cho phép đổi qua lại.
        const { service, rows } = makeService([my(), profile("giang", [0, 0.8, 0.6, 0])]);
        await learn(service, "my", myInMeet);
        expect(rows.find((r) => r.userId === "my").learnedVoices).toHaveLength(1);

        await expect(learn(service, "giang", myInMeet)).resolves.toEqual({ learned: true });
        expect(rows.find((r) => r.userId === "my").learnedVoices).toHaveLength(0);
        expect(rows.find((r) => r.userId === "giang").learnedVoices).toHaveLength(1);

        await expect(learn(service, null, myInMeet)).resolves.toEqual({ learned: false });
        expect(rows.find((r) => r.userId === "giang").learnedVoices).toHaveLength(0);
    });

    it("không học cho người chưa có hồ sơ đã duyệt, nói quá ít, hoặc khác model", async () => {
        const { service, rows } = makeService([my(), profile("pending", [0, 1, 0, 0], { status: VoiceProfileStatus.PENDING })]);

        await expect(learn(service, "khach", myInMeet)).resolves.toEqual({ learned: false, reason: "no-profile" });
        await expect(learn(service, "pending", [0, 1, 0, 0])).resolves.toEqual({ learned: false, reason: "no-profile" });
        await expect(learn(service, "my", myInMeet, { seconds: 3 })).resolves.toEqual({
            learned: false,
            reason: "too-short",
        });
        await expect(learn(service, "my", myInMeet, { model: "model-cu" })).resolves.toEqual({
            learned: false,
            reason: "model-mismatch",
        });
        await expect(learn(service, "my", [], {})).resolves.toEqual({ learned: false, reason: "no-voice" });
        expect(rows.every((r) => !r.learnedVoices?.length)).toBe(true);
    });

    it(`giữ tối đa ${VOICE_MAX_LEARNED} bản học gần nhất`, async () => {
        const { service, rows } = makeService([my()]);
        for (let i = 0; i < VOICE_MAX_LEARNED + 2; i++) {
            await learn(service, "my", myInMeet, { transcriptVersionId: `v${i}` });
        }
        const learned = rows.find((r) => r.userId === "my").learnedVoices;
        expect(learned).toHaveLength(VOICE_MAX_LEARNED);
        expect(learned[0].transcriptVersionId).toBe("v2");
    });

    it("tóm tắt hồ sơ cho biết đã học từ bao nhiêu cuộc họp, không trả vector", async () => {
        const { service, rows } = makeService([my()]);
        await learn(service, "my", myInMeet);

        const summary = VoiceProfileService.summary(rows[0]);

        expect(summary.learnedCount).toBe(1);
        expect(summary.learnedFrom[0]).toEqual(expect.objectContaining({ meetingId: "m1", source: "meet" }));
        expect(JSON.stringify(summary)).not.toContain("embedding");
    });
});
