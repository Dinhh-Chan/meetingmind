import asyncio
import io
import math
import wave
from array import array

import pytest

from app import voice
from app.voice import (
    FRAME_BYTES,
    Segmenter,
    VoiceAssistant,
    VoiceHooks,
    detect_wake,
    spoken_text,
    to_wav,
)


@pytest.mark.parametrize(
    "text, expected",
    [
        ("Trợ lý ơi, hạn nộp báo cáo là khi nào?", "hạn nộp báo cáo là khi nào"),
        ("trợ lí ơi ai làm phần giao diện", "ai làm phần giao diện"),
        ("Ờ, trợ lý ơi cho hỏi tiến độ dự án", "cho hỏi tiến độ dự án"),
        ("Chợ lý ơi. Quyết định tuần trước là gì?", "Quyết định tuần trước là gì"),
        ("Trợ lý à ơi deadline", "deadline"),
        ("Trợ lý ơi.", ""),
        # Whisper nghe nhầm "trợ" (bản ghi thật trên Meet, 10/12).
        ("Chưa Lý ơi", ""),
        ("Chưa lý ơi, hôm nay họp gì", "hôm nay họp gì"),
        ("Trừ lý ơi chào thầy đi", "chào thầy đi"),
        ("Chữ lý ơi", ""),
    ],
)
def test_nhan_cau_goi(text, expected):
    assert detect_wake(text) == expected


@pytest.mark.parametrize(
    "text",
    [
        "Mình nghĩ trợ lý này cần sửa lại",  # nói về trợ lý, không gọi
        "Bot ơi hạn là khi nào",  # giọng nói chỉ nhận "trợ lý ơi"
        "Bác ơi cho cháu hỏi",
        "Chị Ly ơi cho em hỏi",  # gọi người tên Ly
        "Cô Li ơi em nộp bài rồi",
        "Em Ly ơi",
        "Hôm nay mình bàn về phần giao diện và sau đó nếu còn thời gian thì trợ lý ơi",  # quá xa đầu câu
        "",
    ],
)
def test_khong_goi(text):
    assert detect_wake(text) is None


def test_doc_thanh_tieng_bo_nguon_va_cat_gon():
    assert spoken_text("Có hai việc:\n- Viết báo cáo\n- Sửa giao diện\nNguồn: Họp tuần (03/12)") == (
        "Có hai việc. Viết báo cáo. Sửa giao diện"
    )
    long = spoken_text("chữ " * 400)
    assert len(long) <= voice.MAX_SPOKEN + 40 and long.endswith("mình gửi trong chat.")


def _frames(amplitude: int, ms: int) -> list[bytes]:
    n = ms // voice.FRAME_MS
    samples = FRAME_BYTES // 2
    out = []
    for i in range(n):
        frame = array("h", (int(amplitude * math.sin(2 * math.pi * 220 * (i * samples + k) / voice.SAMPLE_RATE)) for k in range(samples)))
        out.append(frame.tobytes())
    return out


def _feed(seg: Segmenter, frames: list[bytes]) -> list[bytes]:
    return [u for u in (seg.feed(f) for f in frames) if u]


def test_cat_cau_theo_khoang_lang():
    seg = Segmenter()
    stream = _frames(60, 1000) + _frames(5000, 1500) + _frames(60, 900) + _frames(5000, 1200) + _frames(60, 900)
    utterances = _feed(seg, stream)
    assert len(utterances) == 2
    # Câu đầu: 1,5 s giọng + đoạn đệm trước + khoảng lặng kết thúc.
    assert 1.5 < len(utterances[0]) / 2 / voice.SAMPLE_RATE < 2.6


def test_bo_tieng_dong_ngan_va_tieng_nen_deu():
    seg = Segmenter()
    assert _feed(seg, _frames(60, 2000) + _frames(5000, 90) + _frames(60, 1500)) == []
    assert _feed(Segmenter(), _frames(200, 5000)) == []


def test_cau_qua_dai_bi_cat():
    utterances = _feed(Segmenter(max_ms=3000), _frames(5000, 7000))
    assert len(utterances) == 2


def test_to_wav():
    with wave.open(io.BytesIO(to_wav(b"\0\0" * 160))) as w:
        assert (w.getframerate(), w.getnchannels(), w.getnframes()) == (16000, 1, 160)


class Fake:
    def __init__(self, answer: str | None = "Hạn là 20/12.\nNguồn: Họp tuần (03/12)"):
        self.answer = answer
        self.events: list = []

    def hooks(self) -> VoiceHooks:
        async def ask(q, sender):
            self.events.append(("ask", q, sender))
            return self.answer

        async def transcribe(pcm):
            return pcm.decode()

        async def tts(text):
            self.events.append(("tts", text))
            return b"RIFF"

        async def play(audio):
            self.events.append(("play",))

        async def set_mic(on):
            self.events.append(("mic", on))

        async def post_chat(text):
            self.events.append(("chat", text))

        return VoiceHooks(ask, transcribe, tts, play, set_mic, post_chat)


def test_hoi_bang_giong_tra_loi_bang_giong_va_chat():
    fake = Fake()

    async def run():
        a = VoiceAssistant(fake.hooks())
        await a.on_text("chuyện khác không liên quan")
        await a.on_text("Trợ lý ơi hạn nộp báo cáo là khi nào")

    asyncio.run(run())
    assert fake.events[0] == ("ask", "hạn nộp báo cáo là khi nào", "giọng nói")
    chat = [e for e in fake.events if e[0] == "chat"]
    assert len(chat) == 1 and "Nguồn: Họp tuần" in chat[0][1]
    assert [e for e in fake.events[1:] if e[0] != "chat"] == [("tts", "Hạn là 20/12"), ("mic", True), ("play",), ("mic", False)]


def test_noi_ngay_khong_cho_gui_chat_xong():
    fake = Fake()
    played = asyncio.Event()

    async def play(audio):
        played.set()

    async def slow_chat(text):
        # Chỉ gửi xong sau khi đã phát tiếng: nếu nói phải chờ chat thì treo ở đây.
        await asyncio.wait_for(played.wait(), timeout=1)
        fake.events.append(("chat", text))

    async def run():
        hooks = fake.hooks()
        hooks.play, hooks.post_chat = play, slow_chat
        await VoiceAssistant(hooks).on_text("Trợ lý ơi hạn nộp báo cáo là khi nào")

    asyncio.run(run())
    assert fake.events[-1][0] == "chat"


def test_cau_dai_doc_cau_dau_truoc():
    first = "Anh An giao Bình sửa ba lỗi giỏ hàng trước thứ Sáu."
    rest = "Chi chuẩn bị slide cho buổi demo."
    assert voice.split_first(f"{first} {rest}") == (first, rest)
    assert voice.split_first(first) == (first, "")
    # Câu đầu quá ngắn thì gộp câu kế, khỏi có quãng lặng.
    assert voice.split_first(f"Dạ có. {first} {rest}") == (f"Dạ có. {first}", rest)

    fake = Fake(f"{first} {rest}")
    first_played = asyncio.Event()

    async def tts(text):
        if text == rest.rstrip("."):
            # Giọng phần sau chỉ xong sau khi câu đầu đã phát: nói không được chờ cả đoạn.
            await asyncio.wait_for(first_played.wait(), timeout=1)
        return text.encode()

    async def play(audio):
        first_played.set()
        fake.events.append(("play", audio.decode()))

    async def run():
        hooks = fake.hooks()
        hooks.tts, hooks.play = tts, play
        await VoiceAssistant(hooks).on_text("Trợ lý ơi có việc gì mới")

    asyncio.run(run())
    assert [e for e in fake.events if e[0] in ("play", "mic")] == [
        ("mic", True), ("play", first), ("play", rest.rstrip(".")), ("mic", False)]


def test_tao_giong_loi_van_gui_chat():
    fake = Fake()

    async def broken(text):
        raise RuntimeError("tts hỏng")

    async def run():
        hooks = fake.hooks()
        hooks.tts = broken
        with pytest.raises(RuntimeError):
            await VoiceAssistant(hooks).on_text("Trợ lý ơi hạn nộp báo cáo là khi nào")

    asyncio.run(run())
    assert [e[0] for e in fake.events] == ["ask", "chat"]


def test_chi_goi_ten_thi_dap_roi_nghe_cau_ke_tiep():
    fake = Fake()

    async def run():
        a = VoiceAssistant(fake.hooks())
        await a.on_text("Trợ lý ơi")
        await a.on_text("ai phụ trách phần slide")
        await a.on_text("câu này không hỏi bot nữa")

    asyncio.run(run())
    asks = [e for e in fake.events if e[0] == "ask"]
    assert fake.events[0] == ("tts", voice.ACK)
    assert asks == [("ask", "ai phụ trách phần slide", "giọng nói")]


def test_core_khong_tra_loi_va_gioi_han_moi_phut():
    fake = Fake(answer=None)

    async def run():
        a = VoiceAssistant(fake.hooks())
        for i in range(voice.RATE_LIMIT + 2):
            await a.on_text(f"trợ lý ơi câu hỏi số {i}")

    asyncio.run(run())
    assert len([e for e in fake.events if e[0] == "ask"]) == voice.RATE_LIMIT
    assert ("tts", voice.NO_ANSWER) in fake.events
    assert not [e for e in fake.events if e[0] == "chat"]


def test_mic_luon_tat_lai_khi_phat_loi():
    fake = Fake()
    hooks = fake.hooks()

    async def broken(audio):
        raise RuntimeError("paplay hỏng")

    hooks.play = broken

    async def run():
        with pytest.raises(RuntimeError):
            await VoiceAssistant(hooks).say("xin chào")

    asyncio.run(run())
    assert fake.events[-1] == ("mic", False)


def test_nho_loi_thoai_gan_nhat_kem_nguoi_noi_bo_cau_goi_bot(monkeypatch):
    fake = Fake()
    hooks = fake.hooks()
    windows = []

    async def speaker(from_ago, to_ago):
        windows.append((from_ago, to_ago))
        return "My Hoàng"

    hooks.speaker = speaker
    clock = [1000.0]
    monkeypatch.setattr(voice.time, "monotonic", lambda: clock[0])

    async def run():
        a = VoiceAssistant(hooks)  # bắt đầu nghe ở giây 1000
        clock[0] = 1065.0
        await a.remember("Lan làm API đăng nhập, hạn thứ sáu", ended=1064.0, duration_s=4.0)
        await a.remember("Trợ lý ơi ai đang họp", ended=1064.5, duration_s=1.0)
        hooks.speaker = None
        await a.remember("Ok chốt vậy", ended=1065.0, duration_s=1.0)
        first = a.recent()
        clock[0] = 1065.0 + voice.HEARD_WINDOW_S + 1
        return first, a.recent()

    first, later = asyncio.run(run())
    assert first == [
        {"atSec": 60, "text": "Lan làm API đăng nhập, hạn thứ sáu", "speaker": "My Hoàng"},
        {"atSec": 64, "text": "Ok chốt vậy"},
    ]
    # Hỏi ai nói trong đúng khoảng câu đó: từ 5 giây trước tới 1 giây trước.
    assert windows == [(5.0, 1.0)]
    assert later == []


def test_cau_hoi_sau_khi_goi_ten_khong_vao_loi_thoai():
    fake = Fake()

    async def run():
        a = VoiceAssistant(fake.hooks())
        await a.on_text("Trợ lý ơi")
        await a.remember("ai phụ trách phần slide", ended=voice.time.monotonic(), duration_s=1.0)
        return a.recent()

    assert asyncio.run(run()) == []


@pytest.mark.parametrize(
    ("text", "hinted", "question"),
    [
        # Câu thật trong các phiên bot ngày 9 và 12/12.
        ("Chủ lươi ơi, hiện tại có những...", "Trợ lý ơi hiện tại có những", "hiện tại có những"),
        ("Trời ơi, hiện tại có nhiệm vụ nào quá hạn?", "Trợ lý ơi hiện tại có nhiệm vụ nào quá hạn", "hiện tại có nhiệm vụ nào quá hạn"),
        ("Trưởng lý ơi, chúc thầy ngày mới vui vẻ đi.", "Trợ lý ơi chúc thầy ngày mới vui vẻ đi", "chúc thầy ngày mới vui vẻ đi"),
        ("Clear tiến độ dự án đến đâu rồi?", "Trợ lý ơi tiến độ dự án đến đâu rồi", "tiến độ dự án đến đâu rồi"),
        # Bản có gợi ý lặp từ: lấy lời hỏi của bản đầu.
        ("Trời ơi, chào định chân đi.", "Trợ lý ơi, trợ lý, trợ lý", "chào định chân đi"),
        ("Cậu Lý ơi!", "Trợ lý ơi", ""),
    ],
)
def test_nghe_lai_ra_cau_goi(text, hinted, question):
    assert detect_wake(text) is None
    assert detect_wake(voice.recover_wake(text, hinted)) == question


@pytest.mark.parametrize(
    ("text", "hinted"),
    [
        ("Trời ơi!", "Trợ lý ơi"),
        ("Chị Ly ơi cho em hỏi", "Trợ lý ơi cho em hỏi"),
        ("Thầy ơi em nộp bài rồi", "Trợ lý ơi em nộp bài rồi"),
        ("Dự án này là dự án gì?", "Dự án này là dự án gì"),
    ],
)
def test_nghe_lai_khong_phai_goi_bot(text, hinted):
    assert voice.recover_wake(text, hinted) is None


def test_chi_nghe_lai_khi_khong_thay_loi_goi():
    fake = Fake()
    hints = []

    async def again(pcm, hint):
        hints.append(hint)
        return "Trợ lý ơi hạn nộp báo cáo là khi nào"

    async def broken(pcm, hint):
        raise RuntimeError("ai-service bận")

    async def run():
        hooks = fake.hooks()
        hooks.transcribe_hint = again
        a = VoiceAssistant(hooks)
        assert await a.check_wake(b"", "Trợ lý ơi có gì mới") == "Trợ lý ơi có gì mới"
        assert hints == []
        assert detect_wake(await a.check_wake(b"", "Trời ơi, hạn nộp báo cáo là khi nào")) == "hạn nộp báo cáo là khi nào"
        assert hints == ["Trợ lý ơi"]
        hooks.transcribe_hint = broken
        assert await a.check_wake(b"", "chuyện khác") == "chuyện khác"

    asyncio.run(run())


def test_voice_client_retries_when_ai_service_refuses_connection(monkeypatch):
    """ai-service đang khởi động lại (từ chối kết nối): thử lại rồi thành công."""
    import urllib.error

    from app import voice as voice_mod

    calls = {"n": 0}

    class Answer:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def read(self):
            return b"ok"

    def fake_urlopen(req, timeout):
        calls["n"] += 1
        if calls["n"] < 3:
            raise urllib.error.URLError(ConnectionRefusedError(111, "Connection refused"))
        return Answer()

    monkeypatch.setattr(voice_mod.urllib.request, "urlopen", fake_urlopen)
    monkeypatch.setattr(voice_mod, "RETRY_DELAYS_S", (0, 0))
    client = voice_mod.VoiceClient(base_url="http://ai", token="t")
    assert client._post("/x", {}) == b"ok"
    assert calls["n"] == 3


def test_voice_client_does_not_retry_timeout(monkeypatch):
    """Quá giờ chờ thì không thử lại (câu sau đã tới)."""
    import socket

    from app import voice as voice_mod

    calls = {"n": 0}

    def fake_urlopen(req, timeout):
        calls["n"] += 1
        raise socket.timeout("timed out")

    monkeypatch.setattr(voice_mod.urllib.request, "urlopen", fake_urlopen)
    client = voice_mod.VoiceClient(base_url="http://ai", token="t")
    try:
        client._post("/x", {})
    except OSError:
        pass
    assert calls["n"] == 1
