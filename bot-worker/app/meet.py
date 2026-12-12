"""Điều khiển một phiên bot trong Google Meet bằng Playwright.

Bot vào phòng như một khách tên "MeetingMind Bot", không bật mic/camera, chờ chủ
phòng cho vào rồi ghi âm thanh Meet phát ra loa ảo PulseAudio của container
(entrypoint.sh), tức giọng những người khác. Bot tự rời khi chỉ còn một mình, khi
cuộc họp kết thúc, khi bị mời ra, hoặc khi Core yêu cầu dừng.

Không vượt rào kiểm soát của Meet: bot hiện đúng tên, phải được chủ phòng
duyệt, và dừng nếu Meet từ chối.
"""

import asyncio
import logging
import re
import signal
import time
from dataclasses import dataclass, field
from enum import Enum
from pathlib import Path
from typing import Awaitable, Callable
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from playwright.async_api import BrowserContext, Page, async_playwright

from app.chat import MeetChat
from app.speakers import SPEAKER_JS, clean_names, to_timeline
from app.voice import VoiceAssistant, VoiceClient, VoiceHooks, play_wav

log = logging.getLogger("bot-worker")

RECORDER_JS = (Path(__file__).parent / "recorder.js").read_text(encoding="utf-8")


class Status(str, Enum):
    """Trùng BotSessionStatus của Core."""

    JOINING = "joining"
    WAITING_ADMISSION = "waiting_admission"
    RECORDING = "recording"
    LEFT = "left"
    FAILED = "failed"


class EndReason(str, Enum):
    ALONE = "alone"
    MEETING_ENDED = "meeting_ended"
    REMOVED = "removed"
    STOP_REQUESTED = "stop_requested"
    MAX_DURATION = "max_duration"


class JoinError(Exception):
    """Không vào được phòng: bị chặn, bị từ chối, hoặc chờ duyệt quá lâu."""


@dataclass
class BotOptions:
    name: str = "MeetingMind Bot"
    admission_timeout_s: float = 300
    # Còn một mình bao lâu thì rời (người cuối cùng đã ra về).
    alone_timeout_s: float = 60
    max_duration_s: float = 4 * 3600
    # Nguồn thu: "monitor" của loa ảo mm_null mà Chromium phát âm thanh Meet ra.
    pulse_source: str = "mm_null.monitor"
    headless: bool = False
    debug_dir: Path | None = None
    # Hồ sơ Chromium đã đăng nhập tài khoản Google của bot (login.sh). Meet chặn
    # khách ẩn danh dùng trình duyệt tự động, nên chạy thật cần hồ sơ này.
    profile_dir: Path | None = None
    # Nghe "bot ơi …" bằng giọng và trả lời qua mic ảo (app/voice.py). Bật thì bot
    # xin quyền micrô, vào phòng ở trạng thái tắt mic, chỉ bật đúng lúc nói.
    voice: bool = False


@dataclass
class RecordingResult:
    path: Path
    bytes: int
    duration_ms: int
    end_reason: EndReason
    started_at: float = 0
    stats: dict = field(default_factory=dict)
    # Ai đang nói trong Meet theo thời gian, mốc tính từ lúc bắt đầu ghi (app/speakers.py).
    speaker_timeline: list = field(default_factory=list)


# Chuỗi trên giao diện Meet tiếng Anh (context đặt locale en-US).
TEXT_BLOCKED = ["You can't join this video call", "You can’t join this video call"]
TEXT_DENIED = ["Someone in the call denied your request", "You can't join this call", "denied your request"]
TEXT_WAITING = ["Asking to be let in", "Please wait until a meeting host brings you into the call"]
TEXT_ENDED = ["You left the meeting", "You've left the meeting", "The call has ended", "This call has ended", "Return to home screen"]
TEXT_REMOVED = ["You've been removed from the meeting", "removed you from the meeting"]
TEXT_ALONE = ["You're the only one here", "No one else is here"]
# Hồ sơ bot đăng nhập cùng tài khoản với một người đang trong phòng: Meet đề
# nghị "chuyển" phiên của người đó sang đây. Bấm vào là đá người thật ra.
TEXT_SAME_ACCOUNT = ["Switch here", "Chuyển sang đây"]


# Nhãn nút: tiếng Anh trước (ép bằng hl=en), tiếng Việt dự phòng khi Meet vẫn
# theo ngôn ngữ tài khoản.
# So khớp phần đầu tên truy cập: nút thật tên "Ask to join without microphone &
# camera", còn "Join" trơn sẽ khớp nhầm "Other ways to join".
LABEL_JOIN = ["Ask to join", "Join now", "Yêu cầu tham gia", "Tham gia ngay"]
LABEL_LEAVE = ["Leave call", "Rời khỏi cuộc gọi"]
LABEL_NO_DEVICES = [
    "Continue without microphone and camera",
    "Continue without microphone",
    "Tiếp tục mà không có micrô và máy ảnh",
]
# Hộp thoại giới thiệu của Meet che cả trang (nút Leave call bị ẩn sau nó), ví
# dụ "Others may see your video differently" khi trình duyệt có quyền thiết bị.
LABEL_DISMISS = ["Got it", "Dismiss", "Đã hiểu", "Bỏ qua"]
LABEL_MIC_OFF = ["Turn off microphone", "Tắt micrô"]
LABEL_MIC_ON = ["Turn on microphone", "Bật micrô"]


def with_english_ui(url: str) -> str:
    """Meet hiển thị theo ngôn ngữ tài khoản Google, không theo locale trình
    duyệt; hl=en ép giao diện tiếng Anh để nhận diện nút ổn định."""
    parts = urlsplit(url)
    query = dict(parse_qsl(parts.query))
    query["hl"] = "en"
    return urlunsplit(parts._replace(query=urlencode(query)))


async def _has_text(page: Page, texts: list[str]) -> bool:
    for t in texts:
        if await page.get_by_text(t, exact=False).first.is_visible():
            return True
    return False


async def _dismiss_popups(page: Page) -> bool:
    """Đóng hộp thoại giới thiệu nếu đang hiện; không có thì không chờ."""
    for name in LABEL_DISMISS:
        button = page.get_by_role("button", name=name, exact=True)
        try:
            if await button.count() and await button.first.is_visible():
                await button.first.click(timeout=2000)
                return True
        except Exception:  # noqa: BLE001 - hộp thoại vừa tự đóng
            continue
    return False


async def _click_first(page: Page, names: list[str], role: str = "button", timeout: float = 2000) -> bool:
    for name in names:
        loc = page.get_by_role(role, name=re.compile(rf"^{re.escape(name)}", re.IGNORECASE))
        try:
            await loc.first.click(timeout=timeout)
            return True
        except Exception:  # noqa: BLE001 - thử nhãn kế tiếp
            continue
    return False


class MeetBot:
    def __init__(
        self,
        join_url: str,
        output: Path,
        options: BotOptions | None = None,
        on_status: Callable[[Status, str | None], Awaitable[None]] | None = None,
        stop_event: asyncio.Event | None = None,
        ask: Callable[[str, str, dict], Awaitable[str | None]] | None = None,
        voice_client: VoiceClient | None = None,
    ) -> None:
        self.join_url = join_url
        self.output = output
        self.options = options or BotOptions()
        self.on_status = on_status
        self.stop_event = stop_event or asyncio.Event()
        # Có thì bot đọc chat Meet và trả lời khi được gọi (app/chat.py).
        self.ask = ask
        self.chat: MeetChat | None = None
        self._chat_errors = 0
        self._shot = 0
        self._t0: float | None = None
        self._tiles_dumped = False
        # Nói bằng giọng cần cả nơi hỏi (Core) lẫn ai-service (chép lời, đọc chữ).
        self.voice_client = voice_client if (self.options.voice and ask) else None
        self.voice: VoiceAssistant | None = None
        self.page: Page | None = None

    async def _status(self, status: Status, detail: str | None = None) -> None:
        log.info("Bot %s%s", status.value, f": {detail}" if detail else "")
        if self.on_status:
            await self.on_status(status, detail)

    async def _debug(self, page: Page, name: str) -> None:
        if not self.options.debug_dir:
            return
        self._shot += 1
        self.options.debug_dir.mkdir(parents=True, exist_ok=True)
        try:
            await page.screenshot(path=self.options.debug_dir / f"{self._shot:02d}-{name}.png")
        except Exception:  # noqa: BLE001 - ảnh dò lỗi không được làm hỏng phiên
            pass

    async def _start_recording(self) -> asyncio.subprocess.Process:
        """Thu âm thanh Meet phát ra loa ảo thành FLAC mono 16 kHz (tần số Whisper dùng)."""
        return await asyncio.create_subprocess_exec(
            "parecord",
            f"--device={self.options.pulse_source}",
            "--file-format=flac",
            "--rate=16000",
            "--channels=1",
            str(self.output),
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.PIPE,
        )

    @staticmethod
    async def _stop_recording(proc: asyncio.subprocess.Process) -> None:
        if proc.returncode is not None:
            return
        # SIGINT để parecord ghi nốt và đóng tệp FLAC đúng chuẩn.
        proc.send_signal(signal.SIGINT)
        try:
            await asyncio.wait_for(proc.wait(), 15)
        except asyncio.TimeoutError:
            proc.kill()
            await proc.wait()

    def _recorded_bytes(self) -> int:
        return self.output.stat().st_size if self.output.exists() else 0

    async def run(self) -> RecordingResult:
        args = [
            "--autoplay-policy=no-user-gesture-required",
            "--disable-dev-shm-usage",
            "--no-sandbox",
            # Cùng kho mật khẩu với login.sh, không thì không đọc được cookie đăng nhập.
            "--password-store=basic",
            # Hồ sơ của bot không kéo dữ liệu đồng bộ (extension, tab) giữa phiên.
            "--disable-sync",
        ]
        # Không cấp quyền mic/camera: bot chỉ nghe, Meet sẽ hỏi "tiếp tục không
        # có mic và camera". Chế độ giọng nói thì cấp mic (nguồn mặc định là
        # monitor của loa ảo mm_voice, xem entrypoint.sh), không cấp camera.
        context_opts: dict = {"locale": "en-US", "viewport": {"width": 1280, "height": 800}}
        if self.voice_client:
            args.append("--use-fake-ui-for-media-stream")
            context_opts["permissions"] = ["microphone"]
        async with async_playwright() as pw:
            if self.options.profile_dir:
                context = await pw.chromium.launch_persistent_context(
                    str(self.options.profile_dir), headless=self.options.headless, args=args, **context_opts
                )
            else:
                browser = await pw.chromium.launch(headless=self.options.headless, args=args)
                context = await browser.new_context(**context_opts)
            try:
                return await self._session(context)
            finally:
                await context.close()

    async def _session(self, context: BrowserContext) -> RecordingResult:
        page = context.pages[0] if context.pages else await context.new_page()
        self.page = page
        await page.add_init_script(RECORDER_JS)
        await page.add_init_script(SPEAKER_JS)

        await self._status(Status.JOINING)
        await page.goto(with_english_ui(self.join_url), wait_until="domcontentloaded")
        await self._join(page)
        await self._wait_admission(page)

        self.output.parent.mkdir(parents=True, exist_ok=True)
        recorder = await self._start_recording()
        started = time.monotonic()
        try:
            # Mốc 0 của bản ghi trên đồng hồ của trang, để quy đổi lượt nói trong Meet.
            self._t0 = await page.evaluate("() => performance.now()")
        except Exception:  # noqa: BLE001 - thiếu mốc thì chỉ mất phần đặt tên theo Meet
            self._t0 = None
        try:
            await self._status(Status.RECORDING)
            await self._debug(page, "recording")
            if self.ask:
                self.chat = MeetChat(page, self._ask, self.options.name, self.options.debug_dir)
            await self._start_voice()
            reason, stats = await self._watch(page, started, recorder)
            timeline = await self._speaker_timeline(page)
            await _click_first(page, LABEL_LEAVE, timeout=3000)
        finally:
            if self.voice:
                await self.voice.stop()
            if self.chat:
                await self.chat.close()
            await self._stop_recording(recorder)
        total = self._recorded_bytes()
        duration_ms = int((time.monotonic() - started) * 1000)
        await self._status(Status.LEFT, reason.value)
        return RecordingResult(self.output, total, duration_ms, reason, started, stats, timeline)

    async def _speaker_timeline(self, page: Page) -> list:
        """Lượt nói theo ô người tham gia trong Meet; lỗi thì trả rỗng (Core đặt tên theo giọng như cũ)."""
        if self._t0 is None:
            return []
        try:
            turns = await page.evaluate("() => window.__mmSpeakers ? window.__mmSpeakers.take() : []")
        except Exception as err:  # noqa: BLE001
            log.warning("Không lấy được lượt nói trong Meet: %s", str(err)[:200])
            return []
        timeline = to_timeline(turns, self._t0, [self.options.name])
        names = sorted({t["name"] for t in timeline})
        log.info("Lượt nói trong Meet: %d lượt, %d người (%s)", len(timeline), len(names), ", ".join(names))
        return timeline

    async def _dump_tiles_once(self, page: Page) -> None:
        """Lưu HTML vài ô người tham gia một lần, để chỉnh cách nhận ai đang nói khi Meet đổi giao diện."""
        if self._tiles_dumped or not self.options.debug_dir:
            return
        self._tiles_dumped = True
        try:
            html = await page.evaluate("() => window.__mmSpeakers ? window.__mmSpeakers.tilesHtml() : ''")
            if html:
                self.options.debug_dir.mkdir(parents=True, exist_ok=True)
                (self.options.debug_dir / "tiles.html").write_text(html, encoding="utf-8")
        except Exception:  # noqa: BLE001 - chỉ để dò lỗi
            pass

    async def _join(self, page: Page) -> None:
        # Hộp thoại hỏi quyền mic/camera xuất hiện vài giây sau khi trang tải.
        await page.wait_for_timeout(4000)
        await self._debug(page, "loaded")
        if await _has_text(page, TEXT_BLOCKED):
            await self._debug(page, "blocked")
            raise JoinError("Meet từ chối khách này (You can't join this video call)")

        if self.voice_client:
            # Có quyền mic: vào phòng với mic tắt, chỉ bật khi trả lời.
            await _click_first(page, LABEL_MIC_OFF, timeout=3000)
        else:
            await _click_first(page, LABEL_NO_DEVICES, timeout=3000)
        await page.wait_for_timeout(1000)

        # Khách ẩn danh phải nhập tên; đã đăng nhập thì Meet dùng tên tài khoản.
        name_box = page.get_by_role("textbox", name="Your name")
        if await name_box.count():
            await name_box.fill(self.options.name, timeout=10_000)

        await self._debug(page, "prejoin")
        if any([await page.get_by_role("button", name=t, exact=True).count() for t in TEXT_SAME_ACCOUNT]):
            raise JoinError(
                "Hồ sơ bot đang đăng nhập cùng tài khoản Google với một người trong phòng; "
                "bot phải dùng tài khoản riêng"
            )
        if not await _click_first(page, LABEL_JOIN, timeout=3000):
            await self._debug(page, "no-join-button")
            raise JoinError("Không thấy nút Ask to join")

    async def _in_call(self, page: Page) -> bool:
        # Phòng chờ kiểu mới của Meet cũng có đủ thanh công cụ và nút "Leave
        # call"; chỉ coi là đã vào khi dòng chờ duyệt không còn.
        if await _has_text(page, TEXT_WAITING):
            return False
        for label in LABEL_LEAVE:
            if await page.get_by_role("button", name=label).first.is_visible():
                return True
        return False

    async def _wait_admission(self, page: Page) -> None:
        deadline = time.monotonic() + self.options.admission_timeout_s
        announced = False
        while time.monotonic() < deadline:
            if await _dismiss_popups(page):
                await self._debug(page, "popup-dismissed")
            if await self._in_call(page):
                return
            if await _has_text(page, TEXT_DENIED):
                await self._debug(page, "denied")
                raise JoinError("Chủ phòng từ chối cho bot vào")
            if not announced and await _has_text(page, TEXT_WAITING):
                announced = True
                await self._status(Status.WAITING_ADMISSION)
                await self._debug(page, "waiting")
            if self.stop_event.is_set():
                raise JoinError("Đã huỷ trước khi được cho vào")
            await page.wait_for_timeout(1000)
        await self._debug(page, "admission-timeout")
        raise JoinError("Chờ chủ phòng duyệt quá lâu")

    async def set_mic(self, on: bool) -> None:
        """Bật/tắt mic trong Meet; không thấy nút thì dùng phím tắt Ctrl+D."""
        page = self.page
        if not page:
            return
        if await _click_first(page, LABEL_MIC_ON if on else LABEL_MIC_OFF, timeout=1500):
            if on:
                # Meet cần một chút để mở lại luồng mic, không thì mất chữ đầu.
                await page.wait_for_timeout(400)
            return
        # Không thấy nút cần bấm: hoặc đã đúng trạng thái, hoặc Meet đổi nhãn.
        other = LABEL_MIC_OFF if on else LABEL_MIC_ON
        if not any([await page.get_by_role("button", name=re.compile(rf"^{re.escape(t)}", re.IGNORECASE)).count() for t in other]):
            await page.keyboard.press("Control+d")

    async def _start_voice(self) -> None:
        if not self.voice_client or not self.ask:
            return
        await self.set_mic(False)  # phòng khi Meet bật lại mic lúc được duyệt vào
        hooks = VoiceHooks(
            ask=self._ask,
            transcribe=self.voice_client.transcribe,
            transcribe_hint=self.voice_client.transcribe,
            tts=self.voice_client.tts,
            play=play_wav,
            set_mic=self.set_mic,
            post_chat=self.chat.send if self.chat else None,
            speaker=self._speaker_between,
        )
        self.voice = VoiceAssistant(hooks)
        try:
            await self.voice.start(self.options.pulse_source)
        except Exception as err:  # noqa: BLE001 - không nghe được giọng thì vẫn ghi âm bình thường
            log.warning("Không bật được chế độ hỏi bằng giọng nói: %s", str(err)[:200])
            self.voice = None

    async def _ask(self, question: str, sender: str) -> str | None:
        """Hỏi Core, gửi kèm người đang có mặt và lời thoại gần nhất của phòng."""
        assert self.ask
        return await self.ask(question, sender, await self._live_context())

    async def _live_context(self) -> dict:
        ctx: dict = {}
        if self.page:
            try:
                names = await self.page.evaluate("() => window.__mmSpeakers ? window.__mmSpeakers.present() : null")
                if isinstance(names, list):
                    ctx["presentParticipants"] = clean_names(names, [self.options.name])
            except Exception as err:  # noqa: BLE001 - thiếu danh sách thì Core dùng danh sách mời
                log.warning("Không đọc được ai đang trong phòng: %s", str(err)[:200])
        if self.voice:
            ctx["recentTranscript"] = self.voice.recent()
        return ctx

    async def _speaker_between(self, from_ago_s: float, to_ago_s: float) -> str | None:
        if not self.page:
            return None
        name = await self.page.evaluate(
            "([a, b]) => window.__mmSpeakers ? window.__mmSpeakers.dominant(a, b) : ''",
            [from_ago_s * 1000, to_ago_s * 1000],
        )
        names = clean_names([name], [self.options.name]) if name else []
        return names[0] if names else None

    async def _poll_chat(self) -> None:
        """Đọc chat mỗi nhịp; lỗi chỉ ghi log (vài lần đầu), không ảnh hưởng ghi âm."""
        if not self.chat:
            return
        try:
            await self.chat.poll()
        except Exception as err:  # noqa: BLE001
            self._chat_errors += 1
            if self._chat_errors <= 3:
                log.warning("Đọc chat Meet lỗi: %s", str(err)[:200])

    async def _watch(self, page: Page, started: float, recorder: asyncio.subprocess.Process) -> tuple[EndReason, dict]:
        alone_since: float | None = None
        stats: dict = {}
        while True:
            await asyncio.sleep(2)
            if recorder.returncode is not None:
                err = (await recorder.stderr.read()).decode(errors="replace").strip()
                raise RuntimeError(f"parecord dừng giữa chừng (mã {recorder.returncode}): {err}")
            elapsed = time.monotonic() - started
            if self.stop_event.is_set():
                return EndReason.STOP_REQUESTED, stats
            await _dismiss_popups(page)
            await self._poll_chat()
            if elapsed > self.options.max_duration_s:
                return EndReason.MAX_DURATION, stats
            if await _has_text(page, TEXT_REMOVED):
                return EndReason.REMOVED, stats
            if not await self._in_call(page) or await _has_text(page, TEXT_ENDED):
                await self._debug(page, "ended")
                return EndReason.MEETING_ENDED, stats
            # Tệp FLAC lớn dần rõ khi có người nói (im lặng nén còn rất ít byte).
            stats = {**await page.evaluate("() => window.__mmRecorder.stats()"), "bytes": self._recorded_bytes()}
            if await _has_text(page, TEXT_ALONE):
                alone_since = alone_since or time.monotonic()
                if time.monotonic() - alone_since > self.options.alone_timeout_s:
                    return EndReason.ALONE, stats
            else:
                alone_since = None
            if int(elapsed) % 30 < 2:
                try:
                    rtp = await page.evaluate("() => window.__mmRecorder.rtp()")
                except Exception as err:  # noqa: BLE001 - chỉ để chẩn đoán, không được làm hỏng phiên ghi
                    rtp = {"error": str(err)[:120]}
                try:
                    speaking = await page.evaluate("() => window.__mmSpeakers ? window.__mmSpeakers.summary() : null")
                except Exception as err:  # noqa: BLE001 - chỉ để chẩn đoán
                    speaking = {"error": str(err)[:120]}
                log.info("Đang ghi %.0fs: %s | âm thanh nhận về: %s | ai đang nói (giây): %s", elapsed, stats, rtp, speaking)
                if elapsed > 60:
                    await self._dump_tiles_once(page)
