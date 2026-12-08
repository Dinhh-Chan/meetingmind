"""Đọc khung chat Google Meet và trả lời khi có người gọi bot.

Chỉ trả lời tin gọi đích danh bot ("@bot …", "bot ơi …", "MeetingMind …"):
chat thường giữa mọi người (gửi email, link) bot bỏ qua. Câu trả lời lấy từ tài
liệu và các cuộc họp cùng dự án (Core tra, xem KnowledgeService.answerForBot).

Giao diện Meet không có API chat cho khách, nên đọc DOM. Tin bot gửi luôn bắt đầu
bằng BOT_PREFIX để không tự trả lời chính mình. Lỗi ở đây không bao giờ được làm
hỏng phiên ghi âm: MeetBot bắt mọi lỗi của poll().
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Awaitable, Callable

from playwright.async_api import Page

log = logging.getLogger("bot-worker")

BOT_PREFIX = "🤖"
# Meet giới hạn một tin chat 500 ký tự; chừa chỗ cho tiền tố và "(1/3)".
MAX_PART = 440
MAX_PARTS = 3
MAX_QUESTION = 1000
# Mỗi phiên tối đa ngần ấy câu hỏi trong một phút: chặn spam đốt lượt gọi AI.
RATE_LIMIT = 6
RATE_WINDOW_S = 60

LABEL_CHAT = ["Chat with everyone", "Chat", "Trò chuyện với mọi người"]
LABEL_INPUT = ["Send a message", "Gửi tin nhắn"]

HINT = (
    "Mình là trợ lý MeetingMind. Gọi mình kèm câu hỏi về tài liệu, quyết định hay "
    "công việc của dự án, ví dụ: @bot hạn nộp báo cáo là khi nào?"
)
BUSY = "Mọi người hỏi hơi nhanh, mình trả lời chậm lại chút nhé."
NO_ANSWER = "Mình chưa trả lời được lúc này (hệ thống tra tài liệu không phản hồi), bạn thử lại sau nhé."


def _fold(text: str) -> str:
    """Chữ thường, bỏ dấu tiếng Việt: "Bót Ơi" và "bot oi" như nhau."""
    text = unicodedata.normalize("NFD", text.casefold()).replace("đ", "d")
    return "".join(ch for ch in text if unicodedata.category(ch) != "Mn")


def _trigger_names(bot_name: str) -> list[str]:
    names = {"bot", "meetingmind", "meetingmind bot", "meeting mind", _fold(bot_name).strip()}
    # Tên dài khớp trước, không thì "meetingmind" ăn mất phần đầu "meetingmind bot".
    return sorted((n for n in names if n), key=len, reverse=True)


def extract_question(text: str, bot_name: str = "MeetingMind Bot") -> str | None:
    """Câu hỏi nếu tin nhắn gọi bot ở đầu câu; "" khi chỉ gọi tên; None khi không gọi bot."""
    raw = unicodedata.normalize("NFC", text or "").strip()
    folded = _fold(raw)
    if len(folded) != len(raw):
        # Chuẩn hoá làm lệch vị trí ký tự (hiếm): so khớp trên bản đã chuẩn hoá luôn.
        raw = folded
    for name in _trigger_names(bot_name):
        pattern = rf"^@?{re.escape(name)}(?![\w])(\s*(oi|a|ơi)(?![\w]))?[\s,:;.!\-–]*"
        m = re.match(pattern, folded)
        if m:
            return raw[m.end():].strip()[:MAX_QUESTION]
    return None


def split_message(text: str, limit: int = MAX_PART, max_parts: int = MAX_PARTS) -> list[str]:
    """Chia câu trả lời thành vài tin vừa giới hạn của Meet, ưu tiên cắt ở xuống dòng, rồi dấu cách."""
    text = text.strip()
    parts: list[str] = []
    while text and len(parts) < max_parts:
        if len(text) <= limit:
            parts.append(text)
            text = ""
            break
        cut = text.rfind("\n", 0, limit)
        if cut < limit // 2:
            cut = text.rfind(" ", 0, limit)
        if cut < limit // 2:
            cut = limit
        parts.append(text[:cut].rstrip())
        text = text[cut:].lstrip()
    if text and parts:
        parts[-1] = parts[-1][: limit - 1].rstrip() + "…"
    if len(parts) > 1:
        parts = [f"{p} ({i}/{len(parts)})" for i, p in enumerate(parts, 1)]
    return parts


@dataclass(frozen=True)
class ChatMessage:
    id: str
    sender: str
    text: str


# Đọc tin trong khung chat. Mỗi tin có data-message-id; tên người gửi nằm ở dòng
# tiêu đề nhóm ("Trường Giang Nguyễn  10:07 PM", tin của chính mình chỉ có giờ).
READ_CHAT_JS = r"""
() => {
  const UI = /^(Hover over a message to pin it|Pin message|Unpin message|Pinned( message)?|Ghim tin nhắn|Bỏ ghim)$/i;
  const HEADER = /^([\s\S]*?)\s*(\d{1,2}:\d{2}(?:\s?[AP]M)?)$/i;
  const nodes = [...document.querySelectorAll('[data-message-id]')]
    // Tin lồng nhau (khung bọc và chữ cùng có thuộc tính): chỉ lấy lớp trong cùng.
    .filter((el) => !el.querySelector('[data-message-id]'));
  return nodes.map((el, i) => {
    const lines = (el.innerText || '').split('\n').map((s) => s.trim()).filter((s) => s && !UI.test(s));
    let sender = '';
    let node = el;
    for (let depth = 0; depth < 6 && node && !sender; depth++) {
      const parent = node.parentElement;
      if (!parent) break;
      for (const child of parent.children) {
        if (child === node || child.contains(el) || child.querySelector('[data-message-id]')) continue;
        const t = (child.innerText || '').trim();
        const m = t.length < 160 ? t.match(HEADER) : null;
        if (m) { sender = m[1].replace(/\s+/g, ' ').trim(); break; }
      }
      node = parent;
    }
    return { id: el.getAttribute('data-message-id') || `i${i}`, sender, text: lines.join('\n') };
  }).filter((m) => m.text);
}
"""


class MeetChat:
    """Theo dõi khung chat của một phiên bot."""

    def __init__(
        self,
        page: Page,
        ask: Callable[[str, str], Awaitable[str | None]],
        bot_name: str = "MeetingMind Bot",
        debug_dir: Path | None = None,
    ) -> None:
        self.page = page
        self.ask = ask
        self.bot_name = bot_name
        self.debug_dir = debug_dir
        self.seen: set[str] = set()
        self.sent: set[str] = set()
        self.asked_at: list[float] = []
        self.tasks: set[asyncio.Task] = set()
        self.send_lock = asyncio.Lock()
        self._last_open_try = 0.0
        self._dumped = False
        self._warned_input = False
        self.started = False

    async def _input(self):
        for label in LABEL_INPUT:
            box = self.page.get_by_role("textbox", name=label)
            if await box.count() and await box.first.is_visible():
                return box.first
        return None

    async def _ensure_open(self) -> bool:
        if await self._input():
            return True
        # Không bấm liên tục khi không mở được (Meet đổi giao diện, bị chặn chat).
        if time.monotonic() - self._last_open_try < 30:
            return False
        self._last_open_try = time.monotonic()
        for label in LABEL_CHAT:
            button = self.page.get_by_role("button", name=re.compile(rf"^{re.escape(label)}", re.IGNORECASE))
            try:
                await button.first.click(timeout=2000)
                await self.page.wait_for_timeout(800)
                if await self._input():
                    return True
            except Exception:  # noqa: BLE001 - thử nhãn kế tiếp
                continue
        return False

    async def _read(self) -> list[ChatMessage]:
        rows = await self.page.evaluate(READ_CHAT_JS)
        return [ChatMessage(r["id"], r.get("sender") or "", r["text"]) for r in rows]

    async def start(self) -> None:
        """Mở khung chat, coi mọi tin đã có là đã đọc (không trả lời lịch sử cũ)."""
        if not await self._ensure_open():
            log.warning("Không mở được khung chat Meet; bot sẽ thử lại sau")
        for msg in await self._read():
            self.seen.add(msg.id)
        self.started = True
        log.info("Đang đọc chat Meet (%d tin có sẵn bỏ qua)", len(self.seen))

    async def poll(self) -> None:
        if not self.started:
            await self.start()
            return
        if not await self._ensure_open():
            return
        messages = await self._read()
        if not messages:
            await self._dump_once()
            return
        for msg in messages:
            if msg.id in self.seen:
                continue
            self.seen.add(msg.id)
            if self._is_own(msg):
                continue
            question = extract_question(msg.text, self.bot_name)
            if question is None:
                continue
            task = asyncio.create_task(self._handle(msg, question))
            self.tasks.add(task)
            task.add_done_callback(self.tasks.discard)

    def _is_own(self, msg: ChatMessage) -> bool:
        text = msg.text.strip()
        return text.startswith(BOT_PREFIX) or text in self.sent

    def _allow(self) -> bool:
        now = time.monotonic()
        self.asked_at = [t for t in self.asked_at if now - t < RATE_WINDOW_S]
        if len(self.asked_at) >= RATE_LIMIT:
            return False
        self.asked_at.append(now)
        return True

    async def _handle(self, msg: ChatMessage, question: str) -> None:
        mention = f"@{msg.sender} " if msg.sender else ""
        try:
            if not question:
                await self.send(f"{mention}{HINT}")
                return
            if not self._allow():
                await self.send(f"{mention}{BUSY}")
                return
            log.info("Chat Meet: %s hỏi bot (%d ký tự)", msg.sender or "?", len(question))
            answer = await self.ask(question, msg.sender)
            await self.send(f"{mention}{answer or NO_ANSWER}")
        except Exception:  # noqa: BLE001 - một câu hỏi lỗi không được làm hỏng phiên
            log.exception("Trả lời chat Meet lỗi")

    async def send(self, text: str) -> None:
        async with self.send_lock:
            if not await self._ensure_open():
                log.warning("Không gửi được tin chat: khung chat chưa mở")
                return
            for part in split_message(text):
                body = f"{BOT_PREFIX} {part}"
                box = await self._input()
                if box is None or not await box.is_enabled():
                    if not self._warned_input:
                        self._warned_input = True
                        log.warning("Chủ phòng đang tắt chat của người tham gia: bot không gửi được tin")
                    return
                await box.fill(body)
                await box.press("Enter")
                self.sent.add(body)
                await self.page.wait_for_timeout(400)

    async def close(self) -> None:
        for task in list(self.tasks):
            task.cancel()

    async def _dump_once(self) -> None:
        """Khung chat có chữ mà không đọc ra tin nào: Meet đổi DOM. Lưu HTML để sửa bộ chọn."""
        if self._dumped or not self.debug_dir:
            return
        try:
            html = await self.page.evaluate(
                """() => {
                  const box = [...document.querySelectorAll('textarea')].find((t) => /message|tin nhắn/i.test(t.getAttribute('aria-label') || ''));
                  let panel = box;
                  for (let i = 0; i < 8 && panel && panel.parentElement; i++) panel = panel.parentElement;
                  return panel && panel.innerText.trim().length > 40 ? panel.outerHTML : '';
                }"""
            )
        except Exception:  # noqa: BLE001
            return
        if not html:
            return
        self._dumped = True
        self.debug_dir.mkdir(parents=True, exist_ok=True)
        (self.debug_dir / "chat-panel.html").write_text(html, encoding="utf-8")
        log.warning("Khung chat có nội dung nhưng không đọc được tin nào; đã lưu chat-panel.html để dò lỗi")
