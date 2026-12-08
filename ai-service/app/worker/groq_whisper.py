"""Whisper chạy trên Groq (AI_STT=groq) thay cho faster-whisper trên máy.

Máy 5880 hay mất GPU trong container, Whisper khi đó chạy CPU: bản ghi 23 phút mất
13 phút. Groq chạy whisper-large-v3 nhanh hơn thời gian thực hàng trăm lần.

Lớp GroqWhisper có cùng giao diện với faster_whisper.WhisperModel mà
whisper_transcriber.py dùng (detect_language, transcribe), nên phần còn lại giữ
nguyên và vẫn chạy trên máy: cân bằng âm, lọc tiếng nói, sửa từ tiếng Việt
(refine.py), tách người nói (diarizer.py), nhận giọng (voice.py).

Khác với Whisper trên máy:
- Không nhận diện ngôn ngữ riêng: mỗi lần nhận diện là một lần gọi API, gói miễn
  phí chỉ 20 lần/phút. Ngôn ngữ chính lấy theo ngôn ngữ cuộc họp Core gửi (mặc
  định "vi"); không có thì để Groq tự nhận.
- Gói miễn phí nhận tệp tới 25 MB: âm thanh được cắt thành khúc ≤ 10 phút (FLAC
  16 kHz mono, khoảng 5–10 MB mỗi khúc), cắt ở chỗ lặng nhất gần ranh giới để
  không cắt đôi một từ.
- Groq không có VAD: phần ngoài các vùng clip_timestamps được làm lặng, mốc thời
  gian giữ nguyên.
"""

from __future__ import annotations

import io
import logging
import math
import os
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from types import SimpleNamespace
from typing import Any, Callable

import httpx
import numpy as np

log = logging.getLogger("ai-worker")

SAMPLE_RATE = 16000

# verbose_json của Groq trả tên ngôn ngữ đầy đủ ("vietnamese"), Whisper trên máy trả mã.
LANGUAGE_CODES = {
    "vietnamese": "vi",
    "english": "en",
    "japanese": "ja",
    "korean": "ko",
    "chinese": "zh",
    "french": "fr",
}


@dataclass(frozen=True)
class Settings:
    api_key: str = ""
    base_url: str = "https://api.groq.com/openai/v1"
    model: str = "whisper-large-v3"
    # 10 phút FLAC 16 kHz mono khoảng 5–10 MB, dưới giới hạn 25 MB của gói miễn phí.
    chunk_s: float = 600.0
    # Tìm chỗ lặng nhất trong ngần này giây trước ranh giới khúc.
    cut_search_s: float = 30.0
    concurrency: int = 3
    timeout_s: float = 300.0
    retries: int = 4
    # Groq bảo chờ lâu hơn ngần này (hết hạn mức giờ/ngày của gói) thì báo lỗi luôn,
    # không giữ job hàng chục phút.
    max_wait_s: float = 120.0
    # Lọc đoạn bịa như faster-whisper: chắc là lặng mà điểm giải mã lại thấp.
    no_speech_threshold: float = 0.6
    log_prob_threshold: float = -1.0

    @classmethod
    def from_env(cls) -> "Settings":
        env = os.environ.get
        return cls(
            api_key=env("GROQ_API_KEY", cls.api_key),
            base_url=env("AI_GROQ_BASE_URL", cls.base_url).rstrip("/"),
            model=env("AI_GROQ_MODEL", cls.model),
            chunk_s=float(env("AI_GROQ_CHUNK_SECONDS", str(cls.chunk_s))),
            concurrency=max(1, int(env("AI_GROQ_CONCURRENCY", str(cls.concurrency)))),
            timeout_s=float(env("AI_GROQ_TIMEOUT_S", str(cls.timeout_s))),
            retries=max(0, int(env("AI_GROQ_RETRIES", str(cls.retries)))),
        )


class GroqError(RuntimeError):
    """Groq không trả được transcript."""


# ---------- Hàm thuần: cắt khúc, làm lặng, ghép từ vào đoạn ----------


def chunk_bounds(audio: np.ndarray, chunk_s: float, search_s: float) -> list[tuple[int, int]]:
    """Ranh giới các khúc (mẫu đầu, mẫu cuối), cắt ở khung 0,5 s lặng nhất trước mỗi mốc."""
    total = len(audio)
    size = int(chunk_s * SAMPLE_RATE)
    if total <= size:
        return [(0, total)]
    frame = SAMPLE_RATE // 2
    search = int(search_s * SAMPLE_RATE)
    bounds: list[tuple[int, int]] = []
    start = 0
    while total - start > size:
        target = start + size
        lo = max(start + frame, target - search)
        best, best_energy = target, math.inf
        for a in range(lo, target - frame + 1, frame // 2):
            energy = float(np.mean(np.square(audio[a : a + frame], dtype=np.float32)))
            if energy < best_energy:
                best, best_energy = a + frame // 2, energy
        bounds.append((start, best))
        start = best
    bounds.append((start, total))
    return bounds


def mask_outside(audio: np.ndarray, clip_timestamps: list[float] | None) -> np.ndarray:
    """Giữ các vùng [đầu, cuối, đầu, cuối…] (giây), phần còn lại thành lặng."""
    if not clip_timestamps:
        return audio
    kept = np.zeros_like(audio)
    for a, b in zip(clip_timestamps[0::2], clip_timestamps[1::2]):
        i, j = max(0, int(a * SAMPLE_RATE)), min(len(audio), int(b * SAMPLE_RATE))
        kept[i:j] = audio[i:j]
    return kept


def to_segments(body: dict[str, Any], offset_s: float, settings: Settings) -> list[SimpleNamespace]:
    """verbose_json của một khúc → đoạn giống faster-whisper (start, end, text, avg_logprob, words).

    Groq trả danh sách từ riêng, không nằm trong đoạn: từ thuộc đoạn chứa điểm giữa
    của nó. Từ có dấu cách đầu như faster-whisper vì diarizer.py ghép từ bằng cách
    nối chuỗi.
    """
    words = [w for w in body.get("words") or [] if str(w.get("word") or "").strip()]
    out: list[SimpleNamespace] = []
    for seg in body.get("segments") or []:
        text = str(seg.get("text") or "").strip()
        if not text:
            continue
        avg_logprob = seg.get("avg_logprob")
        no_speech = seg.get("no_speech_prob")
        if (
            no_speech is not None
            and avg_logprob is not None
            and no_speech > settings.no_speech_threshold
            and avg_logprob < settings.log_prob_threshold
        ):
            continue
        start, end = float(seg["start"]), float(seg["end"])
        # Groq không cho độ tự tin từng từ: dùng độ tự tin của cả đoạn.
        probability = min(1.0, math.exp(avg_logprob)) if avg_logprob is not None else 1.0
        seg_words = [
            SimpleNamespace(
                start=offset_s + float(w["start"]),
                end=offset_s + float(w["end"]),
                word=" " + str(w["word"]).strip(),
                probability=probability,
            )
            for w in words
            if start <= (float(w["start"]) + float(w["end"])) / 2 < end
        ]
        out.append(
            SimpleNamespace(
                start=offset_s + start,
                end=offset_s + end,
                text=" " + text,
                avg_logprob=avg_logprob,
                words=seg_words or None,
            )
        )
    return out


def encode_flac(audio: np.ndarray) -> bytes:
    """float32 16 kHz mono → FLAC trong bộ nhớ (nhỏ bằng nửa WAV)."""
    import av

    pcm = (np.clip(audio, -1.0, 1.0) * 32767).astype(np.int16)
    buf = io.BytesIO()
    with av.open(buf, mode="w", format="flac") as out:
        stream = out.add_stream("flac", rate=SAMPLE_RATE, layout="mono")
        frame = av.AudioFrame.from_ndarray(pcm.reshape(1, -1), format="s16", layout="mono")
        frame.sample_rate = SAMPLE_RATE
        for packet in stream.encode(frame):
            out.mux(packet)
        for packet in stream.encode(None):
            out.mux(packet)
    return buf.getvalue()


# ---------- Gọi Groq ----------


class GroqWhisper:
    """Thay faster_whisper.WhisperModel trong WhisperTranscriber."""

    def __init__(
        self,
        settings: Settings | None = None,
        post: Callable[[bytes, str | None], dict[str, Any]] | None = None,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self.settings = settings or Settings.from_env()
        if not self.settings.api_key and post is None:
            raise GroqError("AI_STT=groq nhưng thiếu GROQ_API_KEY")
        self._post = post or self._post_http
        self._sleep = sleep
        self.label = f"groq/{self.settings.model}"

    def detect_language(self, audio) -> tuple[str | None, float, list]:
        # Không gọi API chỉ để nhận diện ngôn ngữ (xem đầu tệp): xác suất 0 nên
        # whisper_transcriber giữ ngôn ngữ cuộc họp cho cả bài và từng đoạn.
        return None, 0.0, []

    def transcribe(self, audio, language: str | None = None, clip_timestamps=None, **_ignored):
        audio = mask_outside(np.asarray(audio, dtype=np.float32), clip_timestamps)
        bounds = chunk_bounds(audio, self.settings.chunk_s, self.settings.cut_search_s)
        log.info(
            "Groq %s: %.0f s âm thanh, %d khúc, ngôn ngữ %s",
            self.settings.model,
            len(audio) / SAMPLE_RATE,
            len(bounds),
            language or "tự nhận",
        )

        def run(bound: tuple[int, int]) -> tuple[list[SimpleNamespace], str | None]:
            a, b = bound
            piece = audio[a:b]
            if not np.any(piece):
                return [], None
            body = self._call(encode_flac(piece), language)
            return to_segments(body, a / SAMPLE_RATE, self.settings), body.get("language")

        with ThreadPoolExecutor(max_workers=self.settings.concurrency) as pool:
            results = list(pool.map(run, bounds))

        segments = [seg for segs, _ in results for seg in segs]
        heard = next((lang for _, lang in results if lang), None)
        detected = language or LANGUAGE_CODES.get(str(heard or "").lower(), heard)
        return iter(segments), SimpleNamespace(language=detected)

    def _call(self, flac: bytes, language: str | None) -> dict[str, Any]:
        """Gọi kèm thử lại: 429 (quá giới hạn gói) chờ theo retry-after, 5xx và lỗi mạng chờ tăng dần."""
        last: Exception | None = None
        for attempt in range(self.settings.retries + 1):
            try:
                return self._post(flac, language)
            except GroqRetry as err:
                last = err
                if attempt == self.settings.retries:
                    break
                wait = err.after if err.after is not None else min(60.0, 2.0 * 2**attempt)
                if wait > self.settings.max_wait_s:
                    raise GroqError(f"Groq hết hạn mức, phải chờ {wait:.0f} s: {err}") from err
                log.warning("Groq lỗi tạm (%s), thử lại sau %.0f s", err, wait)
                self._sleep(wait)
        raise GroqError(f"Groq không phiên âm được: {last}")

    def _post_http(self, flac: bytes, language: str | None) -> dict[str, Any]:
        data: dict[str, Any] = {
            "model": self.settings.model,
            "response_format": "verbose_json",
            "timestamp_granularities[]": ["word", "segment"],
            "temperature": "0",
        }
        if language:
            data["language"] = language
        try:
            response = httpx.post(
                f"{self.settings.base_url}/audio/transcriptions",
                headers={"Authorization": f"Bearer {self.settings.api_key}"},
                data=data,
                files={"file": ("audio.flac", flac, "audio/flac")},
                timeout=httpx.Timeout(self.settings.timeout_s, connect=15.0),
            )
        except httpx.TransportError as err:
            raise GroqRetry(str(err) or type(err).__name__) from err
        if response.status_code == 429 or response.status_code >= 500:
            raise GroqRetry(f"HTTP {response.status_code}: {response.text[:200]}", retry_after(response.headers.get("retry-after")))
        if response.status_code != 200:
            # 400 sai tham số, 401 sai key, 413 tệp quá lớn: thử lại cũng vô ích.
            raise GroqError(f"HTTP {response.status_code}: {response.text[:300]}")
        return response.json()


def retry_after(value: str | None) -> float | None:
    try:
        return max(0.0, float(value)) if value else None
    except ValueError:
        return None


class GroqRetry(Exception):
    """Lỗi tạm thời, đáng thử lại."""

    def __init__(self, message: str, after: float | None = None) -> None:
        super().__init__(message)
        self.after = after
