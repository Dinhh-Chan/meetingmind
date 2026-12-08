"""Whisper trên Groq (AI_STT=groq): cắt khúc, ghép từ, thử lại, nối vào WhisperTranscriber."""

import numpy as np
import pytest

from app.worker import groq_whisper as gw
from app.worker import whisper_transcriber as wt

SR = gw.SAMPLE_RATE


def body(segments, words, language="vietnamese"):
    return {"language": language, "segments": segments, "words": words}


def test_bai_ngan_mot_khuc():
    audio = np.ones(SR * 60, dtype=np.float32)
    assert gw.chunk_bounds(audio, 600, 30) == [(0, SR * 60)]


def test_cat_khuc_o_cho_lang_nhat_truoc_moc():
    audio = np.full(SR * 25, 0.5, dtype=np.float32)
    # Chỗ lặng ở giây 8–9, trong 5 giây trước mốc 10 giây.
    audio[SR * 8 : SR * 9] = 0
    bounds = gw.chunk_bounds(audio, 10, 5)
    first_cut = bounds[0][1]
    assert SR * 8 <= first_cut <= SR * 9
    # Các khúc nối liền, phủ hết bài, không khúc nào dài quá giới hạn.
    assert bounds[0][0] == 0 and bounds[-1][1] == len(audio)
    assert all(a == prev_b for (_, prev_b), (a, _) in zip(bounds, bounds[1:]))
    assert all(b - a <= SR * 10 for a, b in bounds)


def test_lam_lang_ngoai_clip_timestamps():
    audio = np.ones(SR * 10, dtype=np.float32)
    kept = gw.mask_outside(audio, [1.0, 2.0, 5.0, 6.0])
    assert kept[int(SR * 1.5)] == 1 and kept[int(SR * 5.5)] == 1
    assert kept[int(SR * 3)] == 0 and kept[int(SR * 8)] == 0
    assert len(kept) == len(audio)


def test_ghep_tu_vao_doan_va_cong_moc_khuc():
    b = body(
        [
            {"start": 0.0, "end": 2.0, "text": " Chào mọi người", "avg_logprob": -0.1, "no_speech_prob": 0.01},
            {"start": 2.0, "end": 4.0, "text": "Nam làm API", "avg_logprob": -0.2, "no_speech_prob": 0.01},
        ],
        [
            {"word": "Chào", "start": 0.1, "end": 0.5},
            {"word": "mọi", "start": 0.6, "end": 0.9},
            {"word": "người", "start": 1.0, "end": 1.6},
            {"word": "Nam", "start": 2.1, "end": 2.4},
            {"word": "làm", "start": 2.5, "end": 2.8},
            {"word": "API", "start": 2.9, "end": 3.5},
        ],
    )
    segs = gw.to_segments(b, 600.0, gw.Settings())
    assert [s.text for s in segs] == [" Chào mọi người", " Nam làm API"]
    assert segs[0].start == 600.0 and segs[1].end == 604.0
    # Từ có dấu cách đầu như faster-whisper: diarizer.py nối chuỗi các từ.
    assert "".join(w.word for w in segs[0].words) == " Chào mọi người"
    assert [w.word for w in segs[1].words] == [" Nam", " làm", " API"]
    assert segs[1].words[0].start == pytest.approx(602.1)
    assert 0 < segs[0].words[0].probability <= 1


def test_bo_doan_bia_o_cho_lang():
    b = body(
        [{"start": 0.0, "end": 3.0, "text": "Hãy đăng ký kênh", "avg_logprob": -1.5, "no_speech_prob": 0.9}],
        [{"word": "Hãy", "start": 0.1, "end": 0.4}],
    )
    assert gw.to_segments(b, 0.0, gw.Settings()) == []


class FakePost:
    def __init__(self, replies):
        self.replies = list(replies)
        self.calls: list[tuple[int, str | None]] = []

    def __call__(self, flac: bytes, language):
        self.calls.append((len(flac), language))
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply


def speech(seconds: float) -> np.ndarray:
    t = np.arange(int(SR * seconds)) / SR
    return (0.3 * np.sin(2 * np.pi * 220 * t)).astype(np.float32)


def test_transcribe_nhieu_khuc_gui_flac_va_ngon_ngu():
    one = body([{"start": 0.5, "end": 1.5, "text": "một", "avg_logprob": -0.1}], [{"word": "một", "start": 0.6, "end": 1.0}])
    post = FakePost([one, one])
    model = gw.GroqWhisper(gw.Settings(chunk_s=10, cut_search_s=2, concurrency=1), post=post)
    segments, info = model.transcribe(speech(15), language="vi", beam_size=5, vad_filter=True)
    segments = list(segments)
    assert len(post.calls) == 2
    assert all(size > 0 and lang == "vi" for size, lang in post.calls)
    assert info.language == "vi"
    # Đoạn của khúc thứ hai được cộng mốc đầu khúc.
    assert segments[0].start == pytest.approx(0.5)
    assert segments[1].start > 8


def test_khong_goi_api_cho_khuc_lang_hoan_toan():
    post = FakePost([])
    model = gw.GroqWhisper(gw.Settings(), post=post)
    segments, info = model.transcribe(np.zeros(SR * 5, dtype=np.float32), language=None)
    assert list(segments) == [] and post.calls == []


def test_tu_nhan_ngon_ngu_khi_khong_co_goi_y():
    reply = body([{"start": 0, "end": 1, "text": "hello", "avg_logprob": -0.1}], [], language="english")
    model = gw.GroqWhisper(gw.Settings(), post=FakePost([reply]))
    _, info = model.transcribe(speech(2), language=None)
    assert info.language == "en"


def test_thu_lai_khi_qua_gioi_han_roi_thanh_cong():
    ok = body([{"start": 0, "end": 1, "text": "ok", "avg_logprob": -0.1}], [])
    waits: list[float] = []
    post = FakePost([gw.GroqRetry("HTTP 429", 3.0), gw.GroqRetry("HTTP 503"), ok])
    model = gw.GroqWhisper(gw.Settings(), post=post, sleep=waits.append)
    segments, _ = model.transcribe(speech(2), language="vi")
    assert [s.text for s in segments] == [" ok"]
    assert waits == [3.0, 4.0]


def test_het_han_muc_lau_thi_bao_loi_ngay():
    post = FakePost([gw.GroqRetry("HTTP 429", 1800.0)])
    model = gw.GroqWhisper(gw.Settings(), post=post, sleep=lambda s: pytest.fail("không được chờ"))
    with pytest.raises(gw.GroqError, match="hết hạn mức"):
        list(model.transcribe(speech(2), language="vi")[0])


def test_thieu_key_bao_loi_ro():
    with pytest.raises(gw.GroqError, match="GROQ_API_KEY"):
        gw.GroqWhisper(gw.Settings(api_key=""))


def test_noi_vao_whisper_transcriber(monkeypatch):
    """Groq thay model Whisper; ngôn ngữ cuộc họp dùng cho cả bài, nhãn model ghi groq."""
    monkeypatch.setattr(wt, "speech_filter", lambda audio: {"vad_filter": True})
    monkeypatch.setattr(wt.refine, "enabled", lambda: False)
    reply = body(
        [{"start": 0.2, "end": 1.8, "text": "Nam làm API thứ Sáu", "avg_logprob": -0.1}],
        [
            {"word": "Nam", "start": 0.2, "end": 0.5},
            {"word": "làm", "start": 0.5, "end": 0.8},
            {"word": "API", "start": 0.8, "end": 1.2},
            {"word": "thứ", "start": 1.2, "end": 1.5},
            {"word": "Sáu", "start": 1.5, "end": 1.8},
        ],
    )
    post = FakePost([reply])
    transcriber = wt.WhisperTranscriber(settings=wt.Settings(), model=gw.GroqWhisper(gw.Settings(), post=post))
    transcriber.diarize = False
    result = transcriber.transcribe_audio(speech(4), "vi")
    assert post.calls[0][1] == "vi"
    assert [s["text"] for s in result.segments] == ["Nam làm API thứ Sáu"]
    assert result.language == "vi"
    assert result.model.startswith("groq/whisper-large-v3")


def test_get_transcriber_chon_groq_khi_co_key(monkeypatch):
    from app.worker.transcriber import get_transcriber

    monkeypatch.setenv("AI_STT", "groq")
    monkeypatch.setenv("GROQ_API_KEY", "test")
    assert isinstance(get_transcriber()._model, gw.GroqWhisper)
    # Thiếu key: Whisper trên máy (model nạp khi phiên âm), không làm hỏng worker.
    monkeypatch.delenv("GROQ_API_KEY")
    assert get_transcriber()._model is None
