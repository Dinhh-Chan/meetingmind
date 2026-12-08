import httpx
import pytest

from app.worker import tts


def _transport(status=200, content=b"RIFF....WAVE", seen=None):
    def handler(request: httpx.Request) -> httpx.Response:
        if seen is not None:
            seen.append(request)
        return httpx.Response(status, content=content)

    return httpx.MockTransport(handler)


def test_goi_fpt_tts_dung_model_giong_va_key(monkeypatch):
    monkeypatch.setenv("AI_LLM_API_KEY", "k-123")
    monkeypatch.setenv("AI_LLM_BASE_URL", "https://token-api.fpt.ai/v1/")
    seen = []
    audio = tts.synthesize("  Hạn nộp là 20/12. ", transport=_transport(seen=seen))
    assert audio.startswith(b"RIFF")
    req = seen[0]
    assert str(req.url) == "https://token-api.fpt.ai/v1/audio/speech"
    assert req.headers["Authorization"] == "Bearer k-123"
    body = httpx.Response(200, content=req.content).json()
    assert body == {"model": "FPT.TTS-pro", "input": "Hạn nộp là 20/12.", "voice": "fci_phuongan", "response_format": "wav"}


def test_loi_dich_vu_va_thieu_key(monkeypatch):
    monkeypatch.setenv("AI_LLM_API_KEY", "k")
    with pytest.raises(tts.TtsError, match="400"):
        tts.synthesize("x", transport=_transport(400, b'{"message":"Bad request"}'))
    with pytest.raises(tts.TtsError, match="không phải WAV"):
        tts.synthesize("x", transport=_transport(200, b"{}"))
    monkeypatch.delenv("AI_LLM_API_KEY")
    monkeypatch.delenv("AI_TTS_API_KEY", raising=False)
    with pytest.raises(tts.TtsError, match="Chưa cấu hình"):
        tts.synthesize("x")
