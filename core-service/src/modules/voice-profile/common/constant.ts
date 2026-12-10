/** Mẫu giọng mới đăng ký chờ admin nghe và xác nhận mới được dùng để nhận giọng. */
export enum VoiceProfileStatus {
    PENDING = "pending",
    APPROVED = "approved",
    REJECTED = "rejected",
}

/** Chất lượng mẫu do ai-service chấm: đủ giọng nói, nền yên tĩnh. */
export enum VoiceQuality {
    GOOD = "good",
    SHORT = "short",
    NOISY = "noisy",
}

/**
 * Vân giọng học thêm từ một cuộc họp: tâm giọng của "Người nói N" sau khi có
 * người xác nhận nhãn đó là chủ hồ sơ. Thu đúng kênh của cuộc họp (Meet, micro
 * phòng họp), bù cho chênh lệch với mẫu đọc lúc đăng ký. Chỉ giữ vector.
 */
export interface LearnedVoice {
    embedding: number[];
    /** Model tính vector; khác model của hồ sơ thì không dùng. */
    model: string;
    meetingId: string;
    transcriptVersionId: string;
    speakerLabel: string;
    /** Kênh thu: bot Google Meet hay bản ghi trên trình duyệt / tải lên. */
    source: "meet" | "recording";
    seconds: number;
    addedAt: string;
}
