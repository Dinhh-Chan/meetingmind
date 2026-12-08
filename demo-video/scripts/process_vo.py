"""Cắt lặng đầu/cuối, rút khoảng nghỉ giữa câu, tăng nhịp, nén nhẹ, chuẩn hoá -16 LUFS cho các file lời thoại:
raw/vo -> public/vo/*.flac (48 kHz mono).

Giọng TTS ngắt nghỉ 0,3–0,45 s ở mỗi dấu phẩy/chấm nên nghe chậm: khoảng nghỉ được rút còn ~0,13 s
(trừ dòng có "tighten": false) và cả câu tăng nhịp TEMPO lần, giữ nguyên cao độ.

Giọng banmai hay thêm một tiếng "a" ngắn sau dấu chấm cuối câu: tiếng có thanh ngắn hơn TAIL_MAX
đứng sau khoảng lặng từ TAIL_GAP trở lên ở cuối file bị cắt bỏ. Vì vậy các cụm "Ghi chép tay. /
Sót việc. / ..." (vo02a..d) được đọc riêng từng dòng thay vì đọc một câu rồi cắt.
Chạy xong nhớ chạy scripts/vo_durations.py để cập nhật src/vo-durations.json.
"""
import json, os, re, subprocess
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
lines = json.load(open(os.path.join(ROOT, "scripts", "vo_lines.json"), encoding="utf-8"))
os.makedirs(os.path.join(ROOT, "public", "vo"), exist_ok=True)
TEMPO = 1.1
TIGHTEN = "silenceremove=stop_periods=-1:stop_duration=0.1:stop_threshold=-40dB:stop_silence=0.13,"


def chain(tighten=True):
    return ("silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.02,areverse,"
            "silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.06,areverse,"
            + (TIGHTEN if tighten else "") + f"atempo={TEMPO},"
            "highpass=f=80,equalizer=f=3500:t=q:w=1.2:g=2,acompressor=threshold=-22dB:ratio=3:attack=4:release=90:makeup=3")
TAIL_GAP, TAIL_MAX = 0.35, 0.4


def drop_tail_blob(path):
    """Cắt tiếng lẻ ở cuối (xem docstring đầu file). Trả về số giây đã cắt."""
    dur = float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
                               capture_output=True, text=True).stdout)
    out = subprocess.run(["ffmpeg", "-hide_banner", "-i", path, "-af", f"silencedetect=n=-40dB:d={TAIL_GAP}", "-f", "null", "-"],
                         capture_output=True, text=True).stderr
    starts = [float(x) for x in re.findall(r"silence_start: ([\d.]+)", out)]
    ends = [float(x) for x in re.findall(r"silence_end: ([\d.]+)", out)] + [dur] * (len(re.findall(r"silence_start", out)) - len(re.findall(r"silence_end", out)))
    # Các đoạn có tiếng = phần bù của các khoảng lặng dài.
    voiced, t = [], 0.0
    for a, b in zip(starts, ends):
        if a - t > 0.02:
            voiced.append((t, a))
        t = b
    if dur - t > 0.02:
        voiced.append((t, dur))
    if len(voiced) < 2 or voiced[-1][1] - voiced[-1][0] >= TAIL_MAX:
        return 0.0
    cut = voiced[-2][1] + 0.05
    tmp = path + ".cut.wav"
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", path, "-af", f"atrim=end={cut:.3f},areverse,afade=t=in:d=0.02,areverse", tmp], check=True)
    os.replace(tmp, path)
    return voiced[-1][1] - voiced[-1][0]


def main():
    for lid, item in lines.items():
        src = os.path.join(ROOT, "raw", "vo", lid + ".wav")
        tmp = os.path.join(ROOT, "raw", "vo", lid + ".proc.wav")
        dst = os.path.join(ROOT, "public", "vo", lid + ".flac")
        cut_src = src + ".tail.wav"
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", src, cut_src], check=True)
        cut = drop_tail_blob(cut_src)
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", cut_src, "-af", chain(item.get("tighten", True)), "-ar", "48000", "-ac", "2", tmp], check=True)
        os.remove(cut_src)
        out = subprocess.run(["ffmpeg", "-hide_banner", "-i", tmp, "-af", "ebur128=peak=true", "-f", "null", "-"], capture_output=True, text=True).stderr
        I = float(re.findall(r"I:\s+(-?[\d.]+) LUFS", out)[-1])
        gain = -16.0 - I
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", tmp, "-af", f"volume={gain:.2f}dB,alimiter=limit=0.79:attack=2:release=40:level=disabled",
                        "-ar", "48000", "-ac", "1", "-c:a", "flac", dst], check=True)
        os.remove(tmp)
        dur = float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", dst], capture_output=True, text=True).stdout)
        print(f"{lid}: {dur:.2f}s  (gain {gain:+.1f} dB)" + (f"  bỏ tiếng lẻ cuối dài {cut:.2f}s" if cut else ""))


if __name__ == "__main__":
    main()
