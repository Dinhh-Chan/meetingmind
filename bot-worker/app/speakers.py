"""Ai đang nói trong Google Meet theo thời gian, để Core đặt tên cho "Người nói N".

Bản ghi của bot là một luồng âm thanh trộn, máy chỉ tách được "Người nói 1, 2…".
Meet thì biết ai đang nói: ô của người đó có hiệu ứng (sóng âm, viền sáng) khiến
class/style trong ô đổi liên tục. Script trong trang đếm các thay đổi đó theo từng
ô `[data-participant-id]`, mỗi 250 ms; ô có thay đổi là đang nói. Không dựa vào
tên class (Meet làm rối và đổi theo bản phát hành). Khi cả loạt ô cùng đổi (bố cục
nhảy vì có người vào/ra) thì bỏ nhịp đó.

Đây là heuristic: Core chỉ dùng khi một người chiếm phần lớn thời gian của một
nhãn (xem core meet-speakers.ts). tiles.html trong BOT_DEBUG_DIR để chỉnh lại
khi Meet đổi giao diện.
"""

from __future__ import annotations

import re
import unicodedata

SPEAKER_JS = r"""
(() => {
  if (window.__mmSpeakers) return;
  const BUCKET = 250;   // ms mỗi nhịp đếm
  const HOLD = 800;     // im quá ngần này thì coi là hết lượt nói
  const UI = /^(you|bạn|pin|unpin|more options|mute|unmute|presentation|camera|microphone|ghim|tắt tiếng)\b/i;
  const counts = new Map();
  const names = new Map();
  const open = new Map();
  const turns = [];
  const selfIds = new Set();
  let skipped = 0;

  const tileOf = (node) => {
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    return el ? el.closest('[data-participant-id]') : null;
  };
  // Chữ của icon (Material Symbols: <i class="google-symbols notranslate">keep_outline</i>)
  // nằm lẫn với tên trong ô; chữ thường nối bằng "_" thì không phải tên người.
  const ICON = /^[a-z0-9]+(_[a-z0-9]+)*$/;
  const isIcon = (el) => el.tagName === 'I' || /google-(symbols|material-icons)|material-(icons|symbols)/.test(el.className || '');
  const okName = (t) => t && t.length <= 60 && !UI.test(t) && !ICON.test(t);
  // Tên trong nút của ô: "More options for X", "Pin X to your main screen", "Thêm tùy chọn cho X".
  const LABELS = [/^more options for (.+)$/i, /^pin (.+?) to your main screen$/i, /^(?:thêm )?tùy chọn khác cho (.+)$/i, /^thêm tùy chọn cho (.+)$/i, /^ghim (.+?) (?:vào|lên) màn hình chính/i];
  // Ô chia sẻ màn hình: hình thay đổi liên tục nhưng không phải ai đang nói.
  const PRESENTING = /presentation|bản trình bày|đang trình bày/i;
  const isPresentation = (tile) => [...tile.querySelectorAll('[aria-label]')].some((el) => PRESENTING.test(el.getAttribute('aria-label') || ''));
  const nameOf = (tile) => {
    if (isPresentation(tile)) return '';
    const self = tile.querySelector('[data-self-name]');
    if (self) return self.getAttribute('data-self-name') || '';
    for (const el of tile.querySelectorAll('.notranslate')) {
      if (isIcon(el)) continue;
      const t = (el.textContent || '').trim();
      if (okName(t)) return t;
    }
    for (const el of tile.querySelectorAll('[aria-label]')) {
      const label = (el.getAttribute('aria-label') || '').trim();
      for (const re of LABELS) {
        const m = label.match(re);
        if (m && okName(m[1].trim())) return m[1].trim();
      }
    }
    const lines = (tile.innerText || '').split('\n').map((s) => s.trim()).filter(okName);
    return lines[0] || '';
  };
  const refreshNames = () => {
    for (const tile of document.querySelectorAll('[data-participant-id]')) {
      const id = tile.getAttribute('data-participant-id');
      // Ô của chính bot: không tính (bot nói thì tiếng không nằm trong bản ghi).
      if (id && (tile.querySelector('[data-self-name]') || /\((you|bạn)\)/i.test(tile.innerText || ''))) selfIds.add(id);
      const n = nameOf(tile);
      if (id && n && !names.has(id)) names.set(id, n);
      else if (id && n && n !== names.get(id) && n.length > 1) names.set(id, n);
    }
  };
  const close = (id, o) => {
    turns.push({ id, name: names.get(id) || '', start: o.start, end: o.last });
    if (turns.length > 20000) turns.shift();
  };

  const start = () => {
    if (!document.body) return setTimeout(start, 200);
    new MutationObserver((list) => {
      for (const m of list) {
        const tile = tileOf(m.target);
        if (!tile) continue;
        const id = tile.getAttribute('data-participant-id');
        if (id) counts.set(id, (counts.get(id) || 0) + 1);
      }
    }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class', 'style'] });

    setInterval(() => {
      const now = performance.now();
      const total = new Set([...document.querySelectorAll('[data-participant-id]')].map((t) => t.getAttribute('data-participant-id'))).size;
      let active = [...counts.entries()].filter(([, c]) => c >= 1).map(([id]) => id);
      counts.clear();
      // Cả loạt ô cùng đổi một lúc: bố cục nhảy, không phải nhiều người cùng nói.
      if (active.length >= 3 && active.length >= 0.6 * total) { skipped++; active = []; }
      for (const id of active) {
        const o = open.get(id);
        if (o && now - o.last <= HOLD) o.last = now;
        else { if (o) close(id, o); open.set(id, { start: now - BUCKET, last: now }); }
      }
      for (const [id, o] of open) {
        if (now - o.last > HOLD) { close(id, o); open.delete(id); }
      }
    }, BUCKET);
    setInterval(refreshNames, 2000);
    refreshNames();
  };
  start();

  window.__mmSpeakers = {
    take() {
      refreshNames();
      const out = turns.map((t) => ({ ...t, name: t.name || names.get(t.id) || '' }));
      for (const [id, o] of open) out.push({ id, name: names.get(id) || '', start: o.start, end: o.last });
      return out.filter((t) => !selfIds.has(t.id));
    },
    summary() {
      const secs = {};
      for (const t of this.take()) secs[t.name || t.id] = Math.round(((secs[t.name || t.id] || 0) + (t.end - t.start) / 1000) * 10) / 10;
      return { tiles: names.size, skipped, secs };
    },
    // Tên các ô đang hiện trong phòng (không gồm bot, ô trình bày).
    present() {
      refreshNames();
      const out = [];
      for (const tile of document.querySelectorAll('[data-participant-id]')) {
        const id = tile.getAttribute('data-participant-id');
        if (!id || selfIds.has(id) || isPresentation(tile)) continue;
        const n = names.get(id) || nameOf(tile);
        if (n) out.push(n);
      }
      return out;
    },
    // Ai nói nhiều nhất trong khoảng [fromAgo, toAgo] ms trước bây giờ; '' nếu không rõ.
    dominant(fromAgo, toAgo) {
      const now = performance.now();
      const a = now - fromAgo, b = now - toAgo;
      if (b <= a) return '';
      const talk = new Map();
      const add = (id, s, e) => {
        if (selfIds.has(id)) return;
        const d = Math.min(e, b) - Math.max(s, a);
        if (d > 0) talk.set(id, (talk.get(id) || 0) + d);
      };
      for (const t of turns) add(t.id, t.start, t.end);
      for (const [id, o] of open) add(id, o.start, o.last);
      let best = '', most = 0;
      for (const [id, d] of talk) if (d > most) { most = d; best = id; }
      return most >= 0.3 * (b - a) ? (names.get(best) || '') : '';
    },
    tilesHtml() {
      return [...document.querySelectorAll('[data-participant-id]')].slice(0, 3).map((t) => t.outerHTML.slice(0, 20000)).join('\n\n<!-- ---- -->\n\n');
    },
  };
})();
"""

_SELF = {"you", "ban", "ban (you)", "you (ban)"}
# Chữ của icon Meet (keep_outline, visual_effects…) lọt vào làm tên ở bản cũ.
_ICON = re.compile(r"^[a-z0-9]+(_[a-z0-9]+)+$")
MAX_TURNS = 5000
MERGE_GAP_MS = 300


def _fold(text: str) -> str:
    text = unicodedata.normalize("NFD", (text or "").casefold()).replace("đ", "d")
    return " ".join("".join(ch for ch in text if unicodedata.category(ch) != "Mn").split())


def clean_names(names: list, exclude: list[str] | None = None) -> list[str]:
    """Tên đọc từ các ô Meet → bỏ bot, nhãn "You/Bạn", chữ icon, trùng; giữ thứ tự."""
    skip = _SELF | {_fold(n) for n in (exclude or []) if n}
    out: list[str] = []
    seen: set[str] = set()
    for raw in names or []:
        name = " ".join(str(raw or "").split())
        key = _fold(name)
        if not name or key in skip or _ICON.match(name) or key in seen:
            continue
        seen.add(key)
        out.append(name)
    return out


def to_timeline(turns: list[dict], t0: float, exclude: list[str] | None = None) -> list[dict]:
    """Lượt nói (mốc performance.now) → [{name, startMs, endMs}] tính từ lúc bắt đầu ghi.

    Bỏ ô của chính bot và nhãn "You/Bạn", bỏ lượt chưa có tên, gộp lượt liền nhau
    của cùng một người.
    """
    skip = _SELF | {_fold(n) for n in (exclude or []) if n}
    rows = []
    for t in turns or []:
        name = " ".join(str(t.get("name") or "").split())
        if not name or _fold(name) in skip or _ICON.match(name):
            continue
        start = max(0, round(float(t.get("start", 0)) - t0))
        end = round(float(t.get("end", 0)) - t0)
        if end <= start:
            continue
        rows.append({"name": name, "startMs": start, "endMs": end})
    rows.sort(key=lambda r: (r["name"], r["startMs"]))
    merged: list[dict] = []
    for r in rows:
        last = merged[-1] if merged else None
        if last and last["name"] == r["name"] and r["startMs"] - last["endMs"] <= MERGE_GAP_MS:
            last["endMs"] = max(last["endMs"], r["endMs"])
        else:
            merged.append(dict(r))
    merged.sort(key=lambda r: r["startMs"])
    return merged[:MAX_TURNS]
