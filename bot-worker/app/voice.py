"""Hỏi bot bằng giọng nói trong Google Meet, bot trả lời bằng giọng.

Luồng: nghe âm thanh cuộc họp (monitor của loa ảo mm_null, chính nguồn đang ghi
âm) → cắt thành từng câu theo năng lượng → chép lời bằng phiên âm trực tiếp của
ai-service (GPU) → câu có "trợ lý ơi" thì hỏi Core như câu hỏi chat →
đọc câu trả lời bằng FPT TTS (qua ai-service), phát vào mic ảo mm_voice, bật mic
trong Meet đúng lúc nói rồi tắt. Câu trả lời cũng được gửi vào chat để ai nghe
sót còn đọc lại được, kèm nguồn.

Phải gọi kèm "ơi" ("trợ lý ơi") mới tính: chỉ "trợ lý" thì cuộc họp bàn về trợ
lý cũng thành câu hỏi. Lỗi ở đây chỉ ghi log, không làm hỏng phiên ghi âm.
"""

from __future__ import annotations

import asyncio
import base64
import io
import json
import logging
import math
import os
import re
import time
import unicodedata
import urllib.error
import urllib.request
import wave
from array import array
from collections import deque
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

log = logging.getLogger("bot-worker")

SAMPLE_RATE = 16_000
FRAME_MS = 30
FRAME_BYTES = SAMPLE_RATE * FRAME_MS // 1000 * 2  # s16le mono

WAKE_PHRASE = "Trợ lý ơi"
ACK = "Dạ, mình nghe đây."
NO_ANSWER = "Xin lỗi, mình chưa trả lời được lúc này."
# Gọi "trợ lý ơi" rồi ngừng: câu nói kế tiếp trong ngần ấy giây là câu hỏi.
FOLLOW_UP_S = 10
# Đọc tối đa ngần ấy ký tự; phần còn lại (và nguồn) xem trong chat.
MAX_SPOKEN = 600
# Phần đọc trước dài ít nhất ngần ấy ký tự (khoảng 2,5 giây đọc).
FIRST_PART_MIN = 40
RATE_LIMIT = 4
RATE_WINDOW_S = 60
# Lời thoại gần nhất gửi kèm câu hỏi ("vừa giao việc gì", "vừa nói gì"): giữ
# ngần ấy giây, tối đa ngần ấy câu. Đây là bản chép nhanh từng câu để bot hiểu
# ngữ cảnh, bản chép lời chính thức vẫn làm trên cả bản ghi sau cuộc họp.
HEARD_WINDOW_S = 600
HEARD_MAX = 200


def _fold(text: str) -> str:
    text = unicodedata.normalize("NFD", text.casefold()).replace("đ", "d")
    return "".join(ch for ch in text if unicodedata.category(ch) != "Mn")


# Gọi bằng "trợ lý ơi": "bot ơi" hay bị chép thành "bầu ti ơi", "bác ơi". Whisper
# có lúc viết "trợ lí", "chợ lý", "chưa lý", "trừ lý", "chữ lý"…; bỏ dấu thì về
# "tro ly", "cho ly", "chua ly"… Chỉ nhận các âm gần "trợ", không nhận chữ bất kỳ
# trước "ly ơi" để "chị Ly ơi", "cô Ly ơi" (gọi người tên Ly) không thành gọi bot.
_WAKE_FIRST = r"(?:tro|tru|tra|trua|tre|tho|cho|chu|chua|cha)"
_WAKE = re.compile(rf"(?<![\w]){_WAKE_FIRST} (?:ly|li)\s*(?:oi|a oi)(?![\w])[\s,.:;!?-]*")
# Câu gọi phải nằm ở đầu câu nói (cho phép vài chữ thừa như "ờ", "này").
_WAKE_WITHIN = 25


def detect_wake(text: str) -> str | None:
    """Câu hỏi sau câu gọi bot; "" nếu chỉ gọi; None nếu không gọi bot."""
    raw = unicodedata.normalize("NFC", text or "").strip()
    folded = _fold(raw)
    m = _WAKE.search(folded)
    if not m or m.start() > _WAKE_WITHIN:
        return None
    rest = raw[m.end():] if len(folded) == len(raw) else folded[m.end():]
    return rest.strip(" ,.:;!?-").strip()


# "… ơi" ở đầu câu: phần sau là lời hỏi, dù tên gọi bị chép thành gì.
_CALL = re.compile(r"(?<![\w])oi(?![\w])[\s,.:;!?-]*")
# Gọi người khác ("thầy ơi", "chị Ly ơi"): gợi ý có thể kéo thành "trợ lý ơi".
_OTHER_CALL = re.compile(r"(?<![\w])(?:thay|co|anh|chi|em|ban|nguoi|bac|me)(?: (?:ly|li))? oi(?![\w])")


def recover_wake(text: str, hinted: str) -> str | None:
    """Câu gọi bot bị chép sai, tìm lại bằng bản nghe có gợi ý WAKE_PHRASE.

    Whisper hay chép "trợ lý ơi" thành "trời ơi", "chủ lươi ơi", "trưởng lý ơi": nghe
    lại có gợi ý thì ra đúng. Trên 779 đoạn nói trong 19 bản ghi của bot: bắt 45 câu gọi
    thay vì 29. Lời hỏi lấy của bản nghe thường khi được, vì bản có gợi ý có lúc lặp
    "trợ lý" thay cho lời hỏi. Trả về câu đã sửa; None nếu không phải gọi bot."""
    question = detect_wake(hinted)
    if question is None:
        return None
    raw = unicodedata.normalize("NFC", text or "").strip()
    folded = _fold(raw)
    other = _OTHER_CALL.search(folded)
    if other and other.start() <= _WAKE_WITHIN:
        return None
    m = _CALL.search(folded)
    if m and m.start() <= _WAKE_WITHIN and len(folded) == len(raw):
        question = raw[m.end() :].strip()
        # Chỉ than "Trời ơi!" thì không phải gọi bot.
        if folded.startswith("troi oi") and len(question.split()) < 2:
            return None
    return f"{WAKE_PHRASE}, {question}" if question else f"{WAKE_PHRASE}."


def spoken_text(answer: str) -> str:
    """Phần đọc thành tiếng: bỏ dòng nguồn (đã có trong chat), gạch đầu dòng, cắt gọn."""
    lines = [ln.strip() for ln in answer.splitlines() if ln.strip() and not ln.strip().startswith("Nguồn:")]
    text = ". ".join(ln.lstrip("-•* ").rstrip(".:;") for ln in lines)
    if len(text) > MAX_SPOKEN:
        cut = text.rfind(" ", 0, MAX_SPOKEN)
        text = text[: cut if cut > 0 else MAX_SPOKEN] + ". Phần còn lại mình gửi trong chat."
    return text


def split_first(text: str) -> tuple[str, str]:
    """Tách câu đầu để tạo giọng và đọc ngay, phần sau tạo giọng trong lúc đang đọc.

    Câu đầu quá ngắn ("Dạ có.") thì gộp câu kế: đọc xong trước khi phần sau kịp có
    giọng sẽ thành một quãng lặng giữa câu trả lời."""
    for m in re.finditer(r"[.!?…]\s+", text):
        if m.end() >= FIRST_PART_MIN:
            return text[: m.end()].strip(), text[m.end() :].strip()
    return text, ""


def to_wav(pcm: bytes) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SAMPLE_RATE)
        w.writeframes(pcm)
    return buf.getvalue()


def _rms(frame: bytes) -> float:
    samples = array("h", frame)
    if not samples:
        return 0.0
    return math.sqrt(sum(s * s for s in samples) / len(samples))


class Segmenter:
    """Cắt luồng PCM thành từng câu theo năng lượng, ngưỡng thích nghi với tiếng nền.

    Chỉ để bắt câu gọi bot và câu hỏi ngắn; bản chép lời chính thức vẫn làm trên
    cả bản ghi sau cuộc họp.
    """

    def __init__(
        self,
        min_rms: float = 350,
        ratio: float = 3.0,
        end_silence_ms: int = 700,
        min_ms: int = 500,
        max_ms: int = 12_000,
        pre_ms: int = 240,
    ) -> None:
        self.min_rms = min_rms
        self.ratio = ratio
        self.end_frames = end_silence_ms // FRAME_MS
        self.min_frames = min_ms // FRAME_MS
        self.max_frames = max_ms // FRAME_MS
        self.pre: deque[bytes] = deque(maxlen=pre_ms // FRAME_MS)
        self.floor = min_rms / ratio
        self.frames: list[bytes] = []
        self.voiced = 0
        self.silent = 0

    def feed(self, frame: bytes) -> bytes | None:
        level = _rms(frame)
        threshold = max(self.min_rms, self.floor * self.ratio)
        loud = level >= threshold
        if not self.frames:
            if loud:
                self.frames = [*self.pre, frame]
                self.voiced, self.silent = 1, 0
            else:
                # Tiếng nền đổi chậm: trung bình trượt khi không ai nói.
                self.floor = 0.95 * self.floor + 0.05 * level
                self.pre.append(frame)
            return None
        self.frames.append(frame)
        if loud:
            self.voiced += 1
            self.silent = 0
        else:
            self.silent += 1
        if self.silent >= self.end_frames or len(self.frames) >= self.max_frames:
            frames, voiced = self.frames, self.voiced
            self.frames, self.voiced, self.silent = [], 0, 0
            self.pre.clear()
            if voiced >= self.min_frames // 2 and len(frames) >= self.min_frames:
                return b"".join(frames)
        return None


# Chờ trước lần thử lại thứ 1, 2 khi ai-service từ chối kết nối.
RETRY_DELAYS_S = (0.3, 1.0)


class VoiceClient:
    """Gọi ai-service: chép lời một câu, đọc chữ thành WAV (urllib chạy trong thread)."""

    def __init__(self, base_url: str | None = None, token: str | None = None, timeout: float = 30) -> None:
        self.base_url = (base_url or os.environ.get("AI_SERVICE_URL", "http://ai-service:8000")).rstrip("/")
        self.token = token or os.environ.get("AI_INTERNAL_TOKEN", "")
        self.timeout = timeout

    def _post(self, path: str, body: dict) -> bytes:
        req = urllib.request.Request(
            self.base_url + path,
            data=json.dumps(body).encode(),
            headers={"Content-Type": "application/json", "X-Internal-Token": self.token},
            method="POST",
        )
        # Thử lại khi không kết nối được (ai-service đang khởi động lại): request
        # chưa tới nơi nên gửi lại không trùng. Timeout thì không thử lại: câu
        # nói sau đã tới, chờ thêm chỉ làm bot trả lời chậm hơn.
        for attempt in range(len(RETRY_DELAYS_S) + 1):
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as res:  # noqa: S310 - URL nội bộ từ cấu hình
                    return res.read()
            except urllib.error.URLError as err:
                refused = isinstance(err.reason, ConnectionRefusedError) or "refused" in str(err.reason).lower()
                if not refused or attempt == len(RETRY_DELAYS_S):
                    raise
                time.sleep(RETRY_DELAYS_S[attempt])
        raise RuntimeError("không tới được")  # không chạy tới

    async def transcribe(self, pcm: bytes, hint: str | None = None) -> str:
        body = {"audio": base64.b64encode(to_wav(pcm)).decode(), "language": "vi"}
        if hint:
            body["hint"] = hint
        data = json.loads(await asyncio.to_thread(self._post, "/internal/voice/live-window", body))
        return " ".join(s["text"].strip() for s in data.get("segments", []) if s.get("text")).strip()

    async def tts(self, text: str) -> bytes:
        return await asyncio.to_thread(self._post, "/internal/voice/tts", {"text": text})

    async def close(self) -> None:
        return None


@dataclass
class VoiceHooks:
    """Những việc phụ thuộc Meet/âm thanh, tách ra để test được."""

    ask: Callable[[str, str], Awaitable[str | None]]
    transcribe: Callable[[bytes], Awaitable[str]]
    tts: Callable[[str], Awaitable[bytes]]
    play: Callable[[bytes], Awaitable[None]]
    set_mic: Callable[[bool], Awaitable[None]]
    post_chat: Callable[[str], Awaitable[None]] | None = None
    # Ai nói nhiều nhất trong khoảng (giây trước, giây trước) tính từ bây giờ, theo ô Meet.
    speaker: Callable[[float, float], Awaitable[str | None]] | None = None
    # Nghe lại một câu, ưu tiên cụm từ cho trước (dò câu gọi bot bị chép sai).
    transcribe_hint: Callable[[bytes, str], Awaitable[str]] | None = None


class VoiceAssistant:
    def __init__(self, hooks: VoiceHooks) -> None:
        self.hooks = hooks
        # (PCM của một câu, lúc câu kết thúc theo time.monotonic()).
        self.queue: asyncio.Queue[tuple[bytes, float]] = asyncio.Queue(maxsize=4)
        self.awaiting_until = 0.0
        self.asked_at: list[float] = []
        self.speak_lock = asyncio.Lock()
        # Đang nói (và một chút sau đó): câu nghe được có thể là tiếng bot vọng lại
        # từ loa của người khác, bỏ qua.
        self.speaking = False
        self.quiet_until = 0.0
        self.tasks: list[asyncio.Task] = []
        self.proc: asyncio.subprocess.Process | None = None
        self.started_at = time.monotonic()
        self.heard: deque[dict] = deque(maxlen=HEARD_MAX)

    # ----------------------------------------------------------- âm thanh vào

    async def start(self, source: str = "mm_null.monitor") -> None:
        self.proc = await asyncio.create_subprocess_exec(
            "parec",
            f"--device={source}",
            "--format=s16le",
            f"--rate={SAMPLE_RATE}",
            "--channels=1",
            "--raw",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        self.tasks = [asyncio.create_task(self._listen()), asyncio.create_task(self._work())]
        log.info("Đang nghe câu gọi bằng giọng nói (\"trợ lý ơi …\")")

    async def _listen(self) -> None:
        segmenter = Segmenter()
        assert self.proc and self.proc.stdout
        while True:
            try:
                frame = await self.proc.stdout.readexactly(FRAME_BYTES)
            except asyncio.IncompleteReadError:
                log.warning("Luồng âm thanh để nghe câu gọi bot đã dừng")
                return
            utterance = segmenter.feed(frame)
            if utterance and (self.speaking or time.monotonic() < self.quiet_until):
                continue
            if utterance:
                if self.queue.full():
                    # Không kịp chép lời: bỏ câu cũ nhất, giữ câu mới (thường là câu hỏi).
                    self.queue.get_nowait()
                self.queue.put_nowait((utterance, time.monotonic()))

    async def _work(self) -> None:
        while True:
            pcm, ended = await self.queue.get()
            try:
                text = await self.hooks.transcribe(pcm)
                if text:
                    text = await self.check_wake(pcm, text)
                    await self.remember(text, ended, len(pcm) / (SAMPLE_RATE * 2))
                    await self.on_text(text)
            except Exception as err:  # noqa: BLE001 - một câu lỗi không được dừng việc nghe
                log.warning("Xử lý câu nói lỗi: %s", str(err)[:200])

    async def check_wake(self, pcm: bytes, text: str) -> str:
        """Câu không nghe ra lời gọi bot thì nghe lại có gợi ý; là gọi bot thì trả câu đã sửa."""
        if not self.hooks.transcribe_hint or detect_wake(text) is not None:
            return text
        if time.monotonic() < self.awaiting_until:
            return text  # đang chờ câu hỏi, không cần lời gọi
        try:
            fixed = recover_wake(text, await self.hooks.transcribe_hint(pcm, WAKE_PHRASE))
        except Exception as err:  # noqa: BLE001 - không nghe lại được thì giữ bản đầu
            log.debug("Nghe lại câu gọi lỗi: %s", str(err)[:120])
            return text
        if fixed is None:
            return text
        log.info("Nghe lại ra câu gọi bot (bản đầu chép sai)")
        return fixed

    # ------------------------------------------------------- nhớ lời thoại

    async def remember(self, text: str, ended: float, duration_s: float) -> None:
        """Ghi một câu vào lời thoại gần nhất; câu gọi bot và câu hỏi bot thì bỏ."""
        if detect_wake(text) is not None or time.monotonic() < self.awaiting_until:
            return
        started = ended - duration_s
        speaker = None
        if self.hooks.speaker:
            now = time.monotonic()
            try:
                speaker = await self.hooks.speaker(now - started, now - ended)
            except Exception as err:  # noqa: BLE001 - thiếu tên người nói vẫn giữ được câu
                log.debug("Không đọc được ai đang nói: %s", str(err)[:120])
        row = {"atSec": max(0, round(started - self.started_at)), "text": text.strip()}
        if speaker:
            row["speaker"] = speaker
        self.heard.append({**row, "_t": ended})

    def recent(self) -> list[dict]:
        """Lời thoại trong HEARD_WINDOW_S giây gần nhất, cũ trước mới sau."""
        since = time.monotonic() - HEARD_WINDOW_S
        return [{k: v for k, v in r.items() if k != "_t"} for r in self.heard if r["_t"] >= since]

    # ------------------------------------------------------- hiểu và trả lời

    async def on_text(self, text: str) -> None:
        question = detect_wake(text)
        if question is None:
            if time.monotonic() < self.awaiting_until:
                self.awaiting_until = 0.0
                await self._answer(text)
            return
        if len(question.split()) < 2:
            # Chỉ gọi tên: đáp lại rồi chờ câu hỏi ở câu nói kế tiếp.
            await self.say(ACK)
            self.awaiting_until = time.monotonic() + FOLLOW_UP_S
            return
        self.awaiting_until = 0.0
        await self._answer(question)

    def _allow(self) -> bool:
        now = time.monotonic()
        self.asked_at = [t for t in self.asked_at if now - t < RATE_WINDOW_S]
        if len(self.asked_at) >= RATE_LIMIT:
            return False
        self.asked_at.append(now)
        return True

    async def _answer(self, question: str) -> None:
        if not self._allow():
            log.info("Bỏ câu hỏi giọng nói: quá %d câu/phút", RATE_LIMIT)
            return
        log.info("Câu hỏi giọng nói (%d ký tự)", len(question))
        started = time.monotonic()
        answer = await self.hooks.ask(question, "giọng nói")
        answered = time.monotonic()
        chat: asyncio.Task | None = None

        def send_chat() -> None:
            nonlocal chat
            if self.hooks.post_chat and answer:
                chat = asyncio.create_task(
                    self.hooks.post_chat(f'Trả lời câu hỏi bằng giọng nói "{question[:120]}": {answer}')
                )

        def on_air() -> None:
            # Gõ tin vào chat Meet mất 2–3 giây: gửi trong lúc đang nói, đừng bắt
            # người hỏi chờ gửi xong mới được nghe.
            log.info("Bắt đầu trả lời: hỏi %.1fs, tạo giọng và bật mic %.1fs", answered - started, time.monotonic() - answered)
            send_chat()

        try:
            await self.say(spoken_text(answer) if answer else NO_ANSWER, on_air)
        finally:
            # Không nói được (tạo giọng lỗi) thì câu trả lời vẫn phải có trong chat.
            if chat is None:
                send_chat()
            if chat is not None:
                await chat

    async def say(self, text: str, on_air: Callable[[], None] | None = None) -> None:
        async with self.speak_lock:
            first, rest = split_first(text)
            rest_audio = asyncio.create_task(self.hooks.tts(rest)) if rest else None
            try:
                audio = await self.hooks.tts(first)
                self.speaking = True
                try:
                    await self.hooks.set_mic(True)
                    if on_air:
                        on_air()
                    await self.hooks.play(audio)
                    if rest_audio:
                        await self.hooks.play(await rest_audio)
                finally:
                    await self.hooks.set_mic(False)
                    self.speaking = False
                    self.quiet_until = time.monotonic() + 1.0
            finally:
                if rest_audio:
                    rest_audio.cancel()
                    await asyncio.gather(rest_audio, return_exceptions=True)

    async def stop(self) -> None:
        for task in self.tasks:
            task.cancel()
        if self.proc and self.proc.returncode is None:
            self.proc.kill()
            await self.proc.wait()


async def play_wav(audio: bytes, sink: str = "mm_voice") -> None:
    """Phát WAV vào loa ảo mm_voice; Chrome lấy monitor của nó làm micrô."""
    proc = await asyncio.create_subprocess_exec(
        "paplay",
        f"--device={sink}",
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
    )
    _, err = await proc.communicate(audio)
    if proc.returncode:
        raise RuntimeError(f"paplay lỗi (mã {proc.returncode}): {err.decode(errors='replace')[:200]}")
