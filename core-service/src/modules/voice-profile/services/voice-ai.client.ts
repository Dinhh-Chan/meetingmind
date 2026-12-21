import { Configuration } from "@config/configuration";
import { UpstreamFailure } from "@common/resilience/resilient-call";
import {
    AI_UPSTREAM,
    upstreamToApiError,
} from "@common/resilience/upstream-error";
import { UpstreamRegistry } from "@common/resilience/upstream-registry";
import { ApiError } from "@config/exception/api-error";
import { HttpService } from "@nestjs/axios";
import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { lastValueFrom } from "rxjs";

export interface VoiceEmbedding {
    embedding: number[];
    seconds: number;
    model: string;
    /** good | short | noisy (ai-service cũ không trả thì trống) */
    quality?: string;
}

/** Gọi ai-service tính vân giọng từ các mẫu đọc (route nội bộ, X-Internal-Token). */
@Injectable()
export class VoiceAiClient {
    private readonly logger = new Logger(VoiceAiClient.name);

    constructor(
        private readonly http: HttpService,
        private readonly configService: ConfigService<Configuration>,
        private readonly upstreams: UpstreamRegistry,
    ) {}

    /**
     * Lời gọi nhận giọng chỉ tính toán, không ghi dữ liệu ở ai-service, nên gửi
     * lại vô hại. Câu ghi trực tiếp (`idempotent: false`) thì không chờ thử lại
     * khi timeout: câu sau đã tới, thử lại chỉ làm chữ hiện chậm hơn.
     */
    private send<T>(
        path: string,
        body: unknown,
        timeout: number,
        idempotent = true,
    ) {
        const { serviceUrl, internalToken } = this.configService.get("ai", {
            infer: true,
        });
        return this.upstreams.call(AI_UPSTREAM, { idempotent }, () =>
            lastValueFrom(
                this.http.post<T>(`${serviceUrl}${path}`, body, {
                    headers: { "X-Internal-Token": internalToken },
                    timeout,
                    maxBodyLength: Infinity,
                }),
            ),
        );
    }

    private unavailable(what: string, err: unknown): never {
        if (err instanceof UpstreamFailure) {
            this.logger.warn(`${what} lỗi: ${err.message}`);
            throw upstreamToApiError(err, "error-voice-unavailable");
        }
        const status = (err as { response?: { status?: number } })?.response
            ?.status;
        this.logger.warn(`${what} bị từ chối: HTTP ${status ?? "?"}`);
        throw ApiError.ServiceUnavailable("error-voice-unavailable");
    }

    /** Vân giọng của một câu ghi trực tiếp; câu quá ít giọng nói thì embedding trống. */
    async embedUtterance(
        audio: Buffer,
    ): Promise<{ embedding: number[] | null; seconds: number }> {
        try {
            const res = await this.send<{
                embedding: number[] | null;
                seconds: number;
            }>(
                "/internal/voice/utterance",
                { audio: audio.toString("base64") },
                20_000,
                false,
            );
            return res.data;
        } catch (err) {
            const status = (err as { response?: { status?: number } })?.response
                ?.status;
            // Đoạn âm thanh hỏng: coi như không nhận được người, giao diện giữ người nói trước.
            if (status === 422 || status === 413)
                return { embedding: null, seconds: 0 };
            this.unavailable("Tính vân giọng câu nói", err);
        }
    }

    /** Một câu ghi trực tiếp: chữ (Whisper) và vân giọng để nhận người nói. */
    async transcribeUtterance(
        audio: Buffer,
        language?: string,
    ): Promise<{ text: string; embedding: number[] | null; seconds: number }> {
        try {
            const res = await this.send<{
                text: string;
                embedding: number[] | null;
                seconds: number;
            }>(
                "/internal/voice/live-utterance",
                { audio: audio.toString("base64"), language: language || "vi" },
                60_000,
                false,
            );
            return res.data;
        } catch (err) {
            const status = (err as { response?: { status?: number } })?.response
                ?.status;
            if (status === 422 || status === 413)
                return { text: "", embedding: null, seconds: 0 };
            this.unavailable("Phiên âm câu trực tiếp", err);
        }
    }

    /** Cửa sổ âm thanh chưa chốt lúc ghi trực tiếp → các câu kèm mốc (giây từ đầu cửa sổ). */
    async transcribeWindow(
        audio: Buffer,
        language?: string,
    ): Promise<{
        segments: { start: number; end: number; text: string }[];
        seconds: number;
    }> {
        try {
            const res = await this.send<{
                segments: { start: number; end: number; text: string }[];
                seconds: number;
            }>(
                "/internal/voice/live-window",
                { audio: audio.toString("base64"), language: language || "vi" },
                60_000,
                false,
            );
            return res.data;
        } catch (err) {
            const status = (err as { response?: { status?: number } })?.response
                ?.status;
            if (status === 422 || status === 413)
                return { segments: [], seconds: 0 };
            this.unavailable("Phiên âm cửa sổ trực tiếp", err);
        }
    }

    async embed(samples: Buffer[]): Promise<VoiceEmbedding> {
        try {
            const res = await this.send<VoiceEmbedding>(
                "/internal/voice/embedding",
                { samples: samples.map((s) => s.toString("base64")) },
                120_000,
            );
            return res.data;
        } catch (err) {
            const response = (
                err as {
                    response?: { status?: number; data?: { detail?: unknown } };
                }
            )?.response;
            // Mẫu không đạt (quá ngắn, quá nhỏ, không đọc được): báo đúng lý do cho người dùng.
            if (response?.status === 422 || response?.status === 413) {
                const detail =
                    typeof response.data?.detail === "string"
                        ? response.data.detail
                        : "mẫu không hợp lệ";
                throw ApiError.BadRequest("error-voice-sample-invalid", {
                    reason: detail,
                });
            }
            this.unavailable("Tính vân giọng", err);
        }
    }
}
