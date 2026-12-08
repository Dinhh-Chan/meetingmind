import asyncio

import pytest

from app import chat
from app.chat import BOT_PREFIX, ChatMessage, MeetChat, extract_question, split_message


@pytest.mark.parametrize(
    "text, expected",
    [
        ("@bot hạn nộp báo cáo là khi nào?", "hạn nộp báo cáo là khi nào?"),
        ("Bot ơi, ai làm phần giao diện?", "ai làm phần giao diện?"),
        ("bot oi cho hỏi tiến độ", "cho hỏi tiến độ"),
        ("@MeetingMind Bot: quyết định tuần trước là gì", "quyết định tuần trước là gì"),
        ("meetingmind tóm tắt cuộc họp trước", "tóm tắt cuộc họp trước"),
        ("BOT. Deadline?", "Deadline?"),
        ("@bot", ""),
        ("bot ơi", ""),
    ],
)
def test_nhan_tin_goi_bot(text, expected):
    assert extract_question(text) == expected


@pytest.mark.parametrize(
    "text",
    [
        "nguyengiang01122005@gmail.com",
        "m co doc dc chat k ?",
        "bottle nước ở đâu",
        "hỏi bot giúp mình",  # gọi giữa câu: không tính
        "",
    ],
)
def test_bo_qua_chat_thuong(text):
    assert extract_question(text) is None


def test_ten_bot_tuy_chinh():
    assert extract_question("Trợ lý Nhóm 5 ơi hạn là bao giờ", "Trợ lý Nhóm 5") == "hạn là bao giờ"


def test_chia_tin_dai():
    assert split_message("ngắn") == ["ngắn"]
    parts = split_message("câu dài " * 200, limit=100, max_parts=3)
    assert len(parts) == 3
    assert all(len(p) <= 100 + len(" (3/3)") for p in parts)
    assert parts[0].endswith("(1/3)") and parts[-1].endswith("… (3/3)")


class FakeChat(MeetChat):
    """Thay DOM Meet bằng danh sách tin trong bộ nhớ."""

    def __init__(self, ask):
        super().__init__(page=None, ask=ask)
        self.messages: list[ChatMessage] = []
        self.outbox: list[str] = []

    async def _ensure_open(self):
        return True

    async def _read(self):
        return list(self.messages)

    async def send(self, text):
        body = f"{BOT_PREFIX} {text}"
        self.outbox.append(body)
        self.sent.add(body)
        self.messages.append(ChatMessage(f"own{len(self.outbox)}", "", body))


async def _settle(c: MeetChat):
    await asyncio.gather(*c.tasks)


def test_tra_loi_tin_moi_khong_tra_loi_lich_su():
    async def run():
        asked = []

        async def ask(question, sender):
            asked.append((question, sender))
            return "Hạn là 20/12.\nNguồn: Họp tuần (03/12)"

        c = FakeChat(ask)
        c.messages = [ChatMessage("m1", "An", "@bot câu hỏi cũ trước khi bot vào")]
        await c.poll()  # lượt đầu: chỉ đánh dấu đã đọc
        c.messages += [
            ChatMessage("m2", "Trường Giang Nguyễn", "nguyengiang01122005@gmail.com"),
            ChatMessage("m3", "Trường Giang Nguyễn", "bot ơi hạn nộp báo cáo?"),
        ]
        await c.poll()
        await _settle(c)
        await c.poll()  # tin bot vừa gửi không bị coi là câu hỏi mới
        await _settle(c)
        assert asked == [("hạn nộp báo cáo?", "Trường Giang Nguyễn")]
        assert c.outbox == [f"{BOT_PREFIX} @Trường Giang Nguyễn Hạn là 20/12.\nNguồn: Họp tuần (03/12)"]

    asyncio.run(run())


def test_chi_goi_ten_thi_huong_dan_core_khong_tra_loi_thi_bao():
    async def run():
        async def ask(question, sender):
            return None

        c = FakeChat(ask)
        await c.poll()
        c.messages += [ChatMessage("a", "An", "@bot"), ChatMessage("b", "", "bot ơi ai làm slide?")]
        await c.poll()
        await _settle(c)
        assert c.outbox[0] == f"{BOT_PREFIX} @An {chat.HINT}"
        assert c.outbox[1] == f"{BOT_PREFIX} {chat.NO_ANSWER}"

    asyncio.run(run())


def test_gioi_han_so_cau_hoi_moi_phut():
    async def run():
        async def ask(question, sender):
            return "ok"

        c = FakeChat(ask)
        await c.poll()
        c.messages += [ChatMessage(f"q{i}", "An", f"@bot câu {i}") for i in range(chat.RATE_LIMIT + 2)]
        await c.poll()
        await _settle(c)
        busy = [m for m in c.outbox if chat.BUSY in m]
        assert len(busy) == 2

    asyncio.run(run())


# Khung chat giống Meet thật (rút gọn): tiêu đề nhóm "Tên  giờ", tin có data-message-id,
# tin của chính mình chỉ có giờ, chữ gợi ý ghim lẫn trong bong bóng.
MEET_LIKE_HTML = """
<div aria-label="In-call messages">
  <div class="group">
    <div class="header"><span>Trường Giang Nguyễn</span> <span>10:07 PM</span></div>
    <div class="bubbles">
      <div data-message-id="spaces/x/messages/1"><div>nguyengiang01122005@gmail.com</div></div>
      <div data-message-id="spaces/x/messages/2"><div>bot ơi hạn nộp báo cáo?</div></div>
    </div>
  </div>
  <div class="group">
    <div class="header"><span>10:16 PM</span></div>
    <div class="bubbles">
      <div data-message-id="spaces/x/messages/3"><div>m co doc dc chat k ?</div><div>Hover over a message to pin it</div></div>
    </div>
  </div>
  <textarea aria-label="Send a message"></textarea>
</div>
"""


def test_doc_dom_kieu_meet():
    playwright = pytest.importorskip("playwright.async_api")

    async def run():
        async with playwright.async_playwright() as pw:
            browser = None
            # Image bot-worker có Chromium của Playwright; máy dev thường có Chrome.
            for opts in ({}, {"channel": "chrome"}):
                try:
                    browser = await pw.chromium.launch(**opts)
                    break
                except Exception:  # noqa: BLE001 - thử trình duyệt kế tiếp
                    continue
            if browser is None:
                pytest.skip("Không có Chromium/Chrome để chạy thử DOM")
            page = await browser.new_page()
            await page.set_content(MEET_LIKE_HTML)
            rows = await page.evaluate(chat.READ_CHAT_JS)
            await browser.close()
            return rows

    rows = asyncio.run(run())
    assert rows == [
        {"id": "spaces/x/messages/1", "sender": "Trường Giang Nguyễn", "text": "nguyengiang01122005@gmail.com"},
        {"id": "spaces/x/messages/2", "sender": "Trường Giang Nguyễn", "text": "bot ơi hạn nộp báo cáo?"},
        {"id": "spaces/x/messages/3", "sender": "", "text": "m co doc dc chat k ?"},
    ]
