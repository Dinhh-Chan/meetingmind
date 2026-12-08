"""Chọn bản đọc rõ nhất cho mỗi câu thoại: raw/vo/takes/<id>.<k>.wav -> raw/vo/<id>.wav.

  python scripts/pick_takes.py

Mỗi bản được Whisper medium (trong container ai-worker, nơi đã có sẵn mô hình) phiên âm lại;
chọn bản có tỷ lệ lỗi ký tự thấp nhất so với câu chuẩn ("ref", không có thì "text") trong
vo_lines.json. Kết quả chấm ghi vào raw/vo/takes/scores.json.

Whisper nghe sai hẳn các đoạn rất ngắn (cụm 2–3 âm tiết như "Trễ hạn" thành "Tạm biệt"), nên
đoạn dưới SHORT giây được ghép thêm bản tốt nhất của câu nền CARRIER phía sau rồi mới chấm.
"""
import glob
import json
import os
import shutil
import subprocess

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TAKES = os.path.join(ROOT, "raw", "vo", "takes")
CONTAINER = os.environ.get("AI_WORKER", "meetingmind-ai-worker-1")
LINES = json.load(open(os.path.join(ROOT, "scripts", "vo_lines.json"), encoding="utf-8"))

SCORER = r'''
import glob, json, os, re, sys, unicodedata
import numpy as np
from faster_whisper import WhisperModel
from faster_whisper.audio import decode_audio

refs = json.loads(sys.argv[1])
SHORT, CARRIER = 1.5, "vo06_minutes"
NUM = {"3,4": "ba phẩy bốn", "3.4": "ba phẩy bốn", "12": "mười hai"}

def norm(s):
    s = unicodedata.normalize("NFC", s.lower())
    for k, v in NUM.items():
        s = s.replace(k, v)
    return " ".join(re.sub(r"[^\w\s]", " ", s).split())

def dist(a, b):
    d = list(range(len(b) + 1))
    for i in range(1, len(a) + 1):
        p, d[0] = d[0], i
        for j in range(1, len(b) + 1):
            p, d[j] = d[j], min(d[j] + 1, d[j - 1] + 1, p + (a[i - 1] != b[j - 1]))
    return d[-1]

m = WhisperModel("medium", device="cpu", compute_type="int8")

def score(audio, ref):
    segs, _ = m.transcribe(audio, language="vi", beam_size=5, condition_on_previous_text=False)
    heard = " ".join(s.text.strip() for s in segs)
    ref = norm(ref)
    return {"cer": dist(ref, norm(heard)) / len(ref), "heard": heard}

out, short = {}, []
for f in sorted(glob.glob("/tmp/vo-takes/*.wav")):
    lid, audio = os.path.basename(f).split(".")[0], decode_audio(f)
    if len(audio) < SHORT * 16000:
        short.append((f, lid, audio))
        continue
    out[os.path.basename(f)] = score(audio, refs[lid])
carrier_take = min((k for k in out if k.startswith(CARRIER + ".")), key=lambda k: out[k]["cer"], default=None)
if short and carrier_take is None:
    raise SystemExit(f"cần bản đọc của {CARRIER} làm câu nền")
for f, lid, audio in short:
    carrier = decode_audio("/tmp/vo-takes/" + carrier_take)
    joined = np.concatenate([np.zeros(4000, np.float32), audio, np.zeros(8000, np.float32), carrier])
    out[os.path.basename(f)] = score(joined, refs[lid] + " " + refs[CARRIER])
print(json.dumps(out, ensure_ascii=False))
'''


def main():
    files = sorted(glob.glob(os.path.join(TAKES, "*.wav")))
    if not files:
        raise SystemExit("chưa có bản đọc nào: chạy python scripts/tts.py --takes 4")
    subprocess.run(["docker", "exec", CONTAINER, "sh", "-c", "rm -rf /tmp/vo-takes && mkdir -p /tmp/vo-takes"], check=True)
    for f in files:
        subprocess.run(["docker", "cp", f, f"{CONTAINER}:/tmp/vo-takes/"], check=True, capture_output=True)
    refs = {lid: item.get("ref", item["text"]) for lid, item in LINES.items()}
    r = subprocess.run(["docker", "exec", "-i", CONTAINER, "python", "-", json.dumps(refs, ensure_ascii=False)],
                       input=SCORER, capture_output=True, text=True, check=True)
    scores = json.loads(r.stdout.strip().splitlines()[-1])
    json.dump(scores, open(os.path.join(TAKES, "scores.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)

    for lid in LINES:
        cands = {k: v for k, v in scores.items() if k.split(".")[0] == lid}
        if not cands:
            continue
        best = min(cands, key=lambda k: cands[k]["cer"])
        shutil.copy(os.path.join(TAKES, best), os.path.join(ROOT, "raw", "vo", lid + ".wav"))
        all_cer = " ".join(f"{cands[k]['cer'] * 100:4.1f}" for k in sorted(cands))
        print(f"{lid:16s} chọn {best:22s} lỗi {cands[best]['cer'] * 100:4.1f}%  (các bản: {all_cer})  | {cands[best]['heard']}")


if __name__ == "__main__":
    main()
