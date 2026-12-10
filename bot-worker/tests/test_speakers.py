import asyncio

import pytest

from app.speakers import SPEAKER_JS, to_timeline


def test_quy_doi_moc_bo_bot_va_gop_luot_lien_nhau():
    turns = [
        {"id": "a", "name": "Trường Giang Nguyễn", "start": 1500, "end": 3000},
        {"id": "a", "name": "Trường Giang Nguyễn", "start": 3200, "end": 5000},  # cách 200 ms: gộp
        {"id": "b", "name": "My Hoàng", "start": 6000, "end": 8000},
        {"id": "c", "name": "MeetingMind Bot", "start": 6000, "end": 9000},  # chính bot
        {"id": "d", "name": "You", "start": 6000, "end": 9000},
        {"id": "e", "name": "", "start": 6000, "end": 9000},  # chưa có tên
        {"id": "a", "name": "Trường Giang Nguyễn", "start": 500, "end": 900},  # trước lúc ghi
    ]
    assert to_timeline(turns, t0=1000, exclude=["MeetingMind Bot"]) == [
        {"name": "Trường Giang Nguyễn", "startMs": 500, "endMs": 4000},
        {"name": "My Hoàng", "startMs": 5000, "endMs": 7000},
    ]


def test_dong_thoi_gian_rong():
    assert to_timeline([], 0) == []
    assert to_timeline([{"name": "An", "start": 10, "end": 10}], 0) == []


# Ô người tham gia giống Meet (rút gọn): tên trong .notranslate, chỉ báo âm thanh
# là phần tử con đổi class liên tục khi người đó nói.
TILES_HTML = """
<div data-participant-id="spaces/x/devices/1"><div class="ind"></div><span class="notranslate">Trường Giang Nguyễn</span></div>
<div data-participant-id="spaces/x/devices/2"><div class="ind"></div><span class="notranslate">My Hoàng</span></div>
<div data-participant-id="spaces/x/devices/3"><div class="ind"></div><span data-self-name="Jolibee">Jolibee</span></div>
<div data-participant-id="spaces/x/devices/4"><div class="ind"></div><span class="notranslate">Dinh Tran</span></div>
"""

SIMULATE_JS = """
async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const pulse = async (n, ms) => {
    const el = document.querySelectorAll('[data-participant-id] .ind')[n];
    const end = performance.now() + ms;
    while (performance.now() < end) { el.classList.toggle('lvl'); await sleep(90); }
  };
  await sleep(300);
  const t0 = performance.now();
  await pulse(0, 1500);           // Giang nói 1,5 s
  await sleep(1200);
  await pulse(1, 1000);           // My nói 1 s
  await pulse(2, 800);            // chính bot: không tính
  // Bố cục nhảy: mọi ô cùng đổi một lần, không phải ai đang nói.
  document.querySelectorAll('[data-participant-id] .ind').forEach((el) => el.classList.toggle('moved'));
  await sleep(1500);
  const now = performance.now();
  const S = window.__mmSpeakers;
  return {
    t0,
    turns: S.take(),
    present: S.present(),
    // Ai nói trong khoảng Giang nói, khoảng My nói, khoảng im lặng giữa hai người.
    giang: S.dominant(now - t0, now - (t0 + 1500)),
    my: S.dominant(now - (t0 + 2750), now - (t0 + 3650)),
    nobody: S.dominant(now - (t0 + 1900), now - (t0 + 2500)),
  };
}
"""


def test_nhan_ai_dang_noi_tren_trang_kieu_meet():
    playwright = pytest.importorskip("playwright.async_api")

    async def run():
        async with playwright.async_playwright() as pw:
            browser = None
            for opts in ({}, {"channel": "chrome"}):
                try:
                    browser = await pw.chromium.launch(**opts)
                    break
                except Exception:  # noqa: BLE001 - thử trình duyệt kế tiếp
                    continue
            if browser is None:
                pytest.skip("Không có Chromium/Chrome để chạy thử DOM")
            page = await browser.new_page()
            # set_content không chạy init script (Meet thật tải bằng goto nên có chạy).
            await page.set_content(TILES_HTML)
            await page.add_script_tag(content=SPEAKER_JS)
            result = await page.evaluate(SIMULATE_JS)
            await browser.close()
            return result

    result = asyncio.run(run())
    # Có mặt gồm cả người không nói (Dinh Tran), không gồm ô của bot (Jolibee).
    assert result["present"] == ["Trường Giang Nguyễn", "My Hoàng", "Dinh Tran"]
    assert (result["giang"], result["my"], result["nobody"]) == ("Trường Giang Nguyễn", "My Hoàng", "")
    timeline = to_timeline(result["turns"], result["t0"])
    names = [t["name"] for t in timeline]
    assert names == ["Trường Giang Nguyễn", "My Hoàng"], timeline
    giang, my = timeline
    assert 1200 <= giang["endMs"] - giang["startMs"] <= 2600
    assert giang["startMs"] < 600
    assert 2200 <= my["startMs"] <= 3600
    assert 700 <= my["endMs"] - my["startMs"] <= 2100


def test_icon_ligature_names_are_dropped():
    # Bản cũ đọc nhầm chữ của icon Meet (ghim, hiệu ứng) thành tên người nói.
    turns = [
        {"name": "keep_outline", "start": 1000, "end": 3000},
        {"name": "visual_effects", "start": 1000, "end": 3000},
        {"name": "Dinh Tran", "start": 1000, "end": 3000},
        {"name": "My Hoàng", "start": 4000, "end": 6000},
    ]
    assert [r["name"] for r in to_timeline(turns, 0)] == ["Dinh Tran", "My Hoàng"]


def test_speaker_js_skips_icons_and_presentation_tiles():
    assert "isIcon(el)" in SPEAKER_JS
    assert "isPresentation(tile)" in SPEAKER_JS


def test_clean_names_bo_bot_nhan_ban_icon_va_trung():
    from app.speakers import clean_names

    names = ["My Hoàng", "You", "MeetingMind Bot", "keep_outline", "  my   hoàng ", "Khách Lan", None, ""]
    assert clean_names(names, ["MeetingMind Bot"]) == ["My Hoàng", "Khách Lan"]
