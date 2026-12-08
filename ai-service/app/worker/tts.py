"""Đọc chữ thành giọng nói tiếng Việt (bot trả lời bằng giọng trong Google Meet).

Dùng FPT.TTS-pro qua cổng FPT AI kiểu OpenAI (/audio/speech), cùng key với LLM.
Trả WAV để bot-worker phát thẳng vào mic ảo bằng paplay.
"""

from __future__ import annotations

import os
from dataclasses import dataclass

import httpx

# Một lần đọc chừng 30–40 giây là đủ; dài hơn người nghe trong cuộc họp khó theo.
MAX_CHARS = 1500


class TtsError(Exception):
    pass


@dataclass(frozen=True)
class Settings:
    base_url: str
    api_key: str
    model: str
    voice: str
    timeout_s: float

    @classmethod
    def from_env(cls) -> "Settings":
        env = os.environ.get
        return cls(
            base_url=(env("AI_TTS_BASE_URL") or env("AI_LLM_BASE_URL") or "https://token-api.fpt.ai/v1").rstrip("/"),
            api_key=env("AI_TTS_API_KEY") or env("AI_LLM_API_KEY") or "",
            model=env("AI_TTS_MODEL", "FPT.TTS-pro"),
            # Giọng FPT đang bật: fci_phuongan, fci_vietkhoa, fci_xuantoan, std_banmai, std_quanganh.
            voice=env("AI_TTS_VOICE", "fci_phuongan"),
            timeout_s=float(env("AI_TTS_TIMEOUT_S", "30")),
        )


def synthesize(text: str, voice: str | None = None, transport: httpx.BaseTransport | None = None) -> bytes:
    s = Settings.from_env()
    if not s.api_key:
        raise TtsError("Chưa cấu hình key cho đọc giọng nói (AI_TTS_API_KEY / AI_LLM_API_KEY)")
    body = {"model": s.model, "input": text.strip()[:MAX_CHARS], "voice": voice or s.voice, "response_format": "wav"}
    try:
        with httpx.Client(timeout=s.timeout_s, transport=transport) as client:
            res = client.post(f"{s.base_url}/audio/speech", json=body, headers={"Authorization": f"Bearer {s.api_key}"})
    except httpx.HTTPError as err:
        raise TtsError(f"Gọi dịch vụ đọc giọng lỗi: {type(err).__name__}") from None
    if res.status_code != 200 or not res.content.startswith(b"RIFF"):
        raise TtsError(f"Dịch vụ đọc giọng trả {res.status_code}: {res.text[:200] if res.status_code != 200 else 'không phải WAV'}")
    return res.content
