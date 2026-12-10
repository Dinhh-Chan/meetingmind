import { BaseService } from "@config/service/base.service";
import { ApiError } from "@config/exception/api-error";
import { Entity } from "@module/repository";
import { InjectRepository } from "@module/repository/common/repository";
import { MinioService } from "@module/minio/minio.service";
import { Injectable, Logger } from "@nestjs/common";
import { LearnedVoice, VoiceProfileStatus, VoiceQuality } from "../common/constant";
import { VoiceProfile } from "../entities/voice-profile.entity";
import { VoiceProfileRepository } from "../repositories/voice-profile-repository.interface";
import { VoiceAiClient } from "./voice-ai.client";

/** Số mẫu đọc khi đăng ký giọng. */
export const VOICE_MIN_SAMPLES = 2;
export const VOICE_MAX_SAMPLES = 5;

/** Giữ tối đa ngần này vân giọng học từ cuộc họp mỗi người (bỏ bản cũ nhất). */
export const VOICE_MAX_LEARNED = 5;
/** Nhãn nói ít hơn ngần này giây thì tâm giọng chưa ổn định, không học. */
export const VOICE_LEARN_MIN_SECONDS = 8;
/**
 * Giọng của nhãn giống một người khác hơn chủ hồ sơ quá mức này thì coi là gắn
 * nhầm tên, không học (tránh làm hỏng hồ sơ). Cùng kênh thu, người khác thường
 * dưới 0,25; khác kênh, đúng người vẫn thường hơn người khác.
 */
export const VOICE_LEARN_OTHER_MARGIN = 0.1;

export type LearnResult = {
    learned: boolean;
    reason?: "no-voice" | "no-profile" | "model-mismatch" | "too-short" | "closer-to-other";
};

const cosine = (a: number[], b: number[]) => {
    if (!a?.length || a.length !== b?.length) return -1;
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < a.length; i++) {
        dot += a[i] * b[i];
        na += a[i] * a[i];
        nb += b[i] * b[i];
    }
    return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
};

const approved = (p: VoiceProfile) => !p.status || p.status === VoiceProfileStatus.APPROVED;

/** Các vân giọng dùng để so của một hồ sơ: mẫu đăng ký + bản học cùng model. */
const vectorsOf = (p: VoiceProfile): number[][] => [
    p.embedding,
    ...(p.learnedVoices ?? [])
        .filter((v) => v.model === p.model && v.embedding?.length === p.embedding?.length)
        .map((v) => v.embedding),
];

@Injectable()
export class VoiceProfileService extends BaseService<VoiceProfile, VoiceProfileRepository> {
    private readonly logger = new Logger(VoiceProfileService.name);

    constructor(
        @InjectRepository(Entity.VOICE_PROFILE)
        private readonly voiceProfileRepository: VoiceProfileRepository,
        private readonly voiceAi: VoiceAiClient,
        private readonly minioService: MinioService,
    ) {
        super(voiceProfileRepository);
    }

    /** Trạng thái đăng ký của chính mình; không trả vector ra ngoài. */
    async status(userId: string) {
        const profile = await this.voiceProfileRepository.getOne({ userId });
        if (!profile) return { enrolled: false };
        return { enrolled: true, ...VoiceProfileService.summary(profile) };
    }

    /** Thông tin hiển thị của một vân giọng (không có vector, không có object key). */
    static summary(profile: VoiceProfile) {
        return {
            userId: profile.userId,
            status: profile.status ?? VoiceProfileStatus.APPROVED,
            quality: profile.quality ?? null,
            sampleCount: profile.sampleCount,
            seconds: profile.seconds,
            consentAt: profile.consentAt,
            updatedAt: profile.updatedAt,
            hasSamples: !!profile.sampleKeys?.length,
            learnedCount: (profile.learnedVoices ?? []).filter((v) => v.model === profile.model).length,
            learnedFrom: (profile.learnedVoices ?? [])
                .filter((v) => v.model === profile.model)
                .map((v) => ({ meetingId: v.meetingId, source: v.source, seconds: v.seconds, addedAt: v.addedAt })),
            reviewedById: profile.reviewedById ?? null,
            reviewedAt: profile.reviewedAt ?? null,
        };
    }

    /**
     * Đăng ký (hoặc đăng ký lại) giọng từ các mẫu đọc; bắt buộc đã đồng ý.
     * Mẫu đọc được giữ lại để admin nghe; vân giọng chỉ dùng nhận giọng sau
     * khi admin xác nhận.
     */
    async enroll(userId: string, samples: { buffer: Buffer; mimetype: string }[], consent: boolean) {
        if (!consent) throw ApiError.BadRequest("error-voice-consent-required");
        if (samples.length < VOICE_MIN_SAMPLES || samples.length > VOICE_MAX_SAMPLES) {
            throw ApiError.BadRequest("error-voice-sample-count");
        }
        const { embedding, seconds, model, quality } = await this.voiceAi.embed(samples.map((s) => s.buffer));
        const stamp = Date.now();
        const sampleKeys: string[] = [];
        for (const [i, sample] of samples.entries()) {
            const key = `voice/${userId}/${stamp}-${i + 1}`;
            await this.minioService.putObject(key, sample.buffer, sample.buffer.length, sample.mimetype || "audio/webm");
            sampleKeys.push(key);
        }
        const existing = await this.voiceProfileRepository.getOne({ userId });
        const data = {
            embedding,
            seconds,
            model,
            quality: (quality as VoiceQuality) ?? undefined,
            sampleCount: samples.length,
            consentAt: new Date(),
            sampleKeys,
            sampleMimetype: samples[0]?.mimetype || "audio/webm",
            status: VoiceProfileStatus.PENDING,
            reviewedById: null,
            reviewedAt: null,
            // Đăng ký lại là giọng mới: bỏ những gì đã học theo mẫu cũ.
            learnedVoices: [],
        };
        if (existing) {
            await this.voiceProfileRepository.updateById(existing._id, data);
            await this.removeSamples(existing.sampleKeys);
        } else {
            await this.voiceProfileRepository.create({ userId, ...data });
        }
        return this.status(userId);
    }

    private async removeSamples(keys?: string[] | null) {
        for (const key of keys ?? []) {
            try {
                await this.minioService.removeObject(key);
            } catch (err) {
                this.logger.warn(`Không xoá được mẫu giọng ${key}: ${err.message}`);
            }
        }
    }

    /** Xoá hẳn vân giọng và mẫu đọc (không giữ bản mềm). */
    async remove(userId: string) {
        const existing = await this.voiceProfileRepository.getOne({ userId });
        await this.voiceProfileRepository.deleteOne({ userId });
        await this.removeSamples(existing?.sampleKeys);
        return { enrolled: false };
    }

    /**
     * Vân giọng đã được xác nhận của những người trong danh sách, gửi kèm lệnh
     * phiên âm. Bản chờ xác nhận hoặc bị từ chối không dùng để gợi ý tên.
     */
    async profilesFor(userIds: string[]) {
        if (!userIds.length) return [];
        const profiles = await this.voiceProfileRepository.getMany({ userId: { $in: userIds } });
        // Một người có thể có vài vector (mẫu đọc + bản học từ cuộc họp); các
        // bước ghép lấy vector giống nhất và vẫn chỉ cho mỗi người một nhãn.
        return profiles
            .filter(approved)
            .flatMap((p) => vectorsOf(p).map((embedding) => ({ userId: p.userId, embedding })));
    }

    /**
     * Người dùng vừa xác nhận "Người nói N" (của một bản ghi) là `userId`: học
     * thêm tâm giọng của nhãn đó vào hồ sơ đã duyệt của người này, để lần sau
     * nhận ra họ cả khi giọng đi qua kênh khác mẫu đọc (bot Meet, micro phòng).
     *
     * Trước hết gỡ bản đã học từ cùng nhãn (đổi người hoặc bỏ gắn tên thì hồ sơ
     * cũ không giữ giọng không phải của họ). Không học khi: chưa có hồ sơ đã
     * duyệt (không tự lấy giọng người chưa đồng ý), khác model, nói quá ít, hoặc
     * giọng giống một người khác hơn hẳn (nhiều khả năng gắn nhầm tên).
     */
    async learnFromMeeting(input: {
        userId: string | null;
        meetingId: string;
        transcriptVersionId: string;
        speakerLabel: string;
        embedding?: number[] | null;
        model?: string | null;
        seconds: number;
        source: LearnedVoice["source"];
    }): Promise<LearnResult> {
        const all = await this.voiceProfileRepository.getMany({});
        const sameSpan = (v: LearnedVoice) =>
            v.transcriptVersionId === input.transcriptVersionId && v.speakerLabel === input.speakerLabel;
        for (const p of all) {
            if ((p.learnedVoices ?? []).some(sameSpan)) {
                await this.voiceProfileRepository.updateById(p._id, {
                    learnedVoices: p.learnedVoices.filter((v) => !sameSpan(v)),
                });
                p.learnedVoices = p.learnedVoices.filter((v) => !sameSpan(v));
            }
        }
        if (!input.userId) return { learned: false };
        if (!input.embedding?.length || !input.model) return { learned: false, reason: "no-voice" };

        const profile = all.find((p) => p.userId === input.userId);
        if (!profile || !approved(profile)) return { learned: false, reason: "no-profile" };
        if (profile.model !== input.model || profile.embedding?.length !== input.embedding.length) {
            return { learned: false, reason: "model-mismatch" };
        }
        if (input.seconds < VOICE_LEARN_MIN_SECONDS) return { learned: false, reason: "too-short" };

        const best = (p: VoiceProfile) => Math.max(...vectorsOf(p).map((v) => cosine(input.embedding, v)));
        const own = best(profile);
        const other = Math.max(
            -1,
            ...all.filter((p) => p.userId !== input.userId && approved(p) && p.model === input.model).map(best),
        );
        if (other - own > VOICE_LEARN_OTHER_MARGIN) {
            this.logger.log(
                `Không học giọng ${input.speakerLabel} cho ${input.userId}: giống người khác hơn (${other.toFixed(2)} so với ${own.toFixed(2)})`,
            );
            return { learned: false, reason: "closer-to-other" };
        }

        const entry: LearnedVoice = {
            embedding: input.embedding,
            model: input.model,
            meetingId: input.meetingId,
            transcriptVersionId: input.transcriptVersionId,
            speakerLabel: input.speakerLabel,
            source: input.source,
            seconds: Math.round(input.seconds * 10) / 10,
            addedAt: new Date().toISOString(),
        };
        const learned = [...(profile.learnedVoices ?? []).filter((v) => v.model === input.model), entry].slice(
            -VOICE_MAX_LEARNED,
        );
        await this.voiceProfileRepository.updateById(profile._id, { learnedVoices: learned });
        this.logger.log(
            `Học thêm giọng của ${input.userId} từ ${input.source} (${entry.seconds}s, giống hồ sơ ${own.toFixed(2)}, người khác ${other.toFixed(2)})`,
        );
        return { learned: true };
    }

    /**
     * Người (trong danh sách) có vân giọng đã xác nhận giống câu nói nhất, nếu
     * đủ giống. Một câu lẻ (1–3 s) nhiễu hơn tâm giọng của nhiều câu nên giữ
     * ngưỡng chặt hơn (AI_VOICE_UTTERANCE_THRESHOLD).
     */
    async identify(embedding: number[], userIds: string[]) {
        const profiles = await this.profilesFor(userIds);
        const threshold = Number(process.env.AI_VOICE_UTTERANCE_THRESHOLD ?? 0.5);
        const norm = (v: number[]) => Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
        const a = norm(embedding);
        let best: { userId: string; score: number } | null = null;
        for (const p of profiles) {
            if (!p.embedding || p.embedding.length !== embedding.length) continue;
            const dot = p.embedding.reduce((s, x, i) => s + x * embedding[i], 0);
            const score = dot / (a * norm(p.embedding));
            if (score >= threshold && (!best || score > best.score)) {
                best = { userId: p.userId, score: Math.round(score * 1000) / 1000 };
            }
        }
        return best;
    }

    /**
     * Ghép nhiều giọng (tâm giọng của từng "Người nói N" lúc ghi trực tiếp) với
     * người đã đăng ký giọng, như ghép sau cuộc họp: xét cặp giống nhất trước,
     * mỗi người ứng với một giọng. Tâm của nhiều câu ổn định hơn từng câu lẻ nên
     * nhận ra người mà so từng câu không qua ngưỡng. Cùng ngưỡng với ghép giọng
     * sau cuộc họp (AI_VOICE_MATCH_THRESHOLD, xem ai-service/app/worker/voice.py).
     */
    async matchMany(voices: Record<string, number[]>, userIds: string[]) {
        const profiles = await this.profilesFor(userIds);
        const threshold = Number(process.env.AI_VOICE_MATCH_THRESHOLD ?? 0.4);
        const norm = (v: number[]) => Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
        const pairs: { key: string; userId: string; score: number }[] = [];
        for (const [key, vector] of Object.entries(voices)) {
            for (const p of profiles) {
                if (!p.embedding || p.embedding.length !== vector.length) continue;
                const dot = p.embedding.reduce((s, x, i) => s + x * vector[i], 0);
                pairs.push({ key, userId: p.userId, score: dot / (norm(vector) * norm(p.embedding)) });
            }
        }
        pairs.sort((a, b) => b.score - a.score);
        const matches: Record<string, { userId: string; score: number }> = {};
        const used = new Set<string>();
        for (const { key, userId, score } of pairs) {
            if (score < threshold) break;
            if (matches[key] || used.has(userId)) continue;
            matches[key] = { userId, score: Math.round(score * 1000) / 1000 };
            used.add(userId);
        }
        return matches;
    }

    /** Vân giọng của các thành viên (màn admin), không kèm vector. */
    async listFor(userIds: string[]) {
        if (!userIds.length) return [];
        const profiles = await this.voiceProfileRepository.getMany({ userId: { $in: userIds } });
        return profiles.map((p) => VoiceProfileService.summary(p));
    }

    /** Admin xác nhận hoặc từ chối mẫu giọng. */
    async review(userId: string, approve: boolean, reviewerId: string) {
        const profile = await this.voiceProfileRepository.getOne({ userId });
        if (!profile) throw ApiError.NotFound("error-voice-not-found");
        const updated = await this.voiceProfileRepository.updateById(profile._id, {
            status: approve ? VoiceProfileStatus.APPROVED : VoiceProfileStatus.REJECTED,
            reviewedById: reviewerId,
            reviewedAt: new Date(),
        });
        return VoiceProfileService.summary(updated);
    }

    /** Một mẫu đọc (đánh số từ 0) để nghe lại. */
    async sample(userId: string, index: number) {
        const profile = await this.voiceProfileRepository.getOne({ userId });
        const key = profile?.sampleKeys?.[index];
        if (!key) throw ApiError.NotFound("error-voice-not-found");
        return { stream: await this.minioService.getObject(key), mimetype: profile.sampleMimetype || "audio/webm" };
    }
}
