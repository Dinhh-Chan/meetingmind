"""Phiên âm. Bản stub để thông luồng; AI_STT=whisper chạy Whisper trên máy, AI_STT=groq chạy Whisper trên Groq."""

import logging
import os
import uuid
from dataclasses import dataclass, field
from typing import Any, Protocol

log = logging.getLogger("ai-worker")


@dataclass
class TranscriptResult:
    run_id: str
    model: str
    # Mỗi đoạn: speakerLabel, startMs, endMs, text, confidence, language.
    segments: list[dict[str, Any]] = field(default_factory=list)
    # Ngôn ngữ nói nhiều nhất (mã ISO 639-1) và tỷ lệ thời lượng từng ngôn ngữ.
    language: str | None = None
    languages: dict[str, float] = field(default_factory=dict)
    # Nhãn người nói → người đã đăng ký giọng: {"Người nói 1": {"userId", "score"}}.
    speaker_matches: dict[str, dict[str, Any]] = field(default_factory=dict)
    # Tâm giọng (vector đã chuẩn hoá) của từng nhãn và model tính ra nó: Core giữ
    # lại để khi người dùng xác nhận "Người nói N là X" thì học thêm giọng của X
    # đúng như thu trong cuộc họp (kênh Meet, micro phòng họp…).
    speaker_voices: dict[str, list[float]] = field(default_factory=dict)
    voice_model: str | None = None


class Transcriber(Protocol):
    async def transcribe(
        self, bucket: str, object_key: str, language: str, voice_profiles: list[dict] | None = None
    ) -> TranscriptResult: ...


class StubTranscriber:
    """Trả transcript cố định để kiểm chứng đường đi của luồng.

    Dùng câu ví dụ trong tài liệu nghiệp vụ mục 7 vì nó chứa đủ thứ cần kiểm
    tra sau đó: một người giao việc, một người nhận, một hạn mơ hồ và một
    người liên quan không rõ trách nhiệm.
    """

    async def transcribe(
        self, bucket: str, object_key: str, language: str, voice_profiles: list[dict] | None = None
    ) -> TranscriptResult:
        log.warning(
            "Đang dùng StubTranscriber (AI_STT chưa bật). object=%s/%s",
            bucket,
            object_key,
        )
        segments = [
                {
                    "speakerLabel": "Speaker 1",
                    "startMs": 0,
                    "endMs": 6000,
                    "text": "Chào mọi người, hôm nay mình chốt phần đăng nhập.",
                    "confidence": 0.95,
                },
                {
                    "speakerLabel": "Speaker 1",
                    "startMs": 755000,
                    "endMs": 762000,
                    "text": "Nam phụ trách API đăng nhập, thứ Sáu gửi bản đầu tiên để Lan kiểm thử.",
                    "confidence": 0.92,
                },
                {
                    "speakerLabel": "Speaker 2",
                    "startMs": 762000,
                    "endMs": 770000,
                    "text": "Hay là mình dùng luôn JWT cho gọn, chưa cần session.",
                    "confidence": 0.9,
                },
            ]
        for s in segments:
            s["language"] = "vi"
        return TranscriptResult(
            run_id=str(uuid.uuid4()),
            model="stub",
            segments=segments,
            language="vi",
            languages={"vi": 1.0},
        )


def get_transcriber() -> Transcriber:
    engine = os.environ.get("AI_STT", "stub").lower()
    if engine == "whisper":
        from app.worker.whisper_transcriber import WhisperTranscriber

        return WhisperTranscriber()
    if engine == "groq":
        # Whisper chạy trên Groq; tách người nói, nhận giọng, sửa từ vẫn chạy trên máy.
        from app.worker.groq_whisper import GroqWhisper
        from app.worker.whisper_transcriber import WhisperTranscriber

        if os.environ.get("GROQ_API_KEY"):
            return WhisperTranscriber(model=GroqWhisper())
        log.warning("AI_STT=groq nhưng thiếu GROQ_API_KEY, chạy Whisper trên máy")
        return WhisperTranscriber()
    return StubTranscriber()
