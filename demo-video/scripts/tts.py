"""Sinh lời thoại tiếng Việt bằng FPT AI TTS (FPT.AI-VITs).

  python tts.py            # sinh tất cả dòng trong LINES -> raw/vo/<id>.wav
  python tts.py --takes 4  # mỗi dòng đọc 4 lần -> raw/vo/takes/<id>.<k>.wav, rồi chạy pick_takes.py
  python tts.py --takes 4 --offset 4 vo04_capture  # đọc thêm cho dòng còn yếu (đánh số tiếp từ 4)
  python tts.py test "câu thử" thuminh

VITs đọc mỗi lần một khác (độ dài âm ngẫu nhiên), có lần méo chữ: nên sinh vài bản
rồi để pick_takes.py chọn bản Whisper nghe đúng nhất. Từ tiếng Anh viết theo cách đọc
(Uýt-xờ-pơ, Tre-lô, Gu-gồ Mít), câu chuẩn để chấm nằm ở trường "ref" của vo_lines.json.

Khoá lấy từ biến FPT_AI_API_KEY trong ../../.env (không in ra).
"""
import json, os, sys
import requests

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ENV = os.path.join(os.path.dirname(ROOT), ".env")
OUT = os.path.join(ROOT, "raw", "vo")


def key():
    if os.environ.get("FPT_AI_API_KEY"):
        return os.environ["FPT_AI_API_KEY"]
    for line in open(ENV, encoding="utf-8"):
        line = line.strip()
        if line.startswith("FPT_AI_API_KEY="):
            return line.split("=", 1)[1].strip().strip('"').strip("'")
    raise SystemExit("thiếu FPT_AI_API_KEY")


def speak(text, voice, path, speed=1):
    r = requests.post("https://token-api.fpt.ai/v1/audio/speech",
                      headers={"Authorization": f"Bearer {key()}", "Content-Type": "application/json"},
                      json={"model": "FPT.AI-VITs", "input": text, "voice": voice, "speed": speed}, timeout=120)
    if r.status_code != 200:
        raise SystemExit(f"TTS lỗi {r.status_code}: {r.text[:300]}")
    with open(path, "wb") as f:
        f.write(r.content)
    print("ok", os.path.basename(path), len(r.content), r.headers.get("content-type"))


# Chọn sau khi nghe thử các giọng FPT ở out/giong-mau. Tốc độ 1,4–1,5 bắt đầu méo chữ nên
# dừng ở 1,25; process_vo.py rút khoảng nghỉ và tăng nhịp thêm.
VOICE = "banmai"
SPEED = 1.25
LINES = json.load(open(os.path.join(ROOT, "scripts", "vo_lines.json"), encoding="utf-8")) if os.path.exists(os.path.join(ROOT, "scripts", "vo_lines.json")) else {}

if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    if len(sys.argv) > 1 and sys.argv[1] == "test":
        text, voice = sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else VOICE
        name = sys.argv[4] if len(sys.argv) > 4 else "test_" + voice
        speak(text, voice, os.path.join(OUT, name + ".wav"))
    else:
        args = sys.argv[1:]
        takes = offset = 0
        if args[:1] == ["--takes"]:
            takes, args = int(args[1]), args[2:]
        if args[:1] == ["--offset"]:
            offset, args = int(args[1]), args[2:]
        only = set(args)
        for lid, item in LINES.items():
            if only and lid not in only:
                continue
            voice, speed = item.get("voice", VOICE), item.get("speed", SPEED)
            if not takes:
                speak(item["text"], voice, os.path.join(OUT, lid + ".wav"), speed)
                continue
            os.makedirs(os.path.join(OUT, "takes"), exist_ok=True)
            for k in range(offset, offset + takes):
                speak(item["text"], voice, os.path.join(OUT, "takes", f"{lid}.{k}.wav"), speed)
