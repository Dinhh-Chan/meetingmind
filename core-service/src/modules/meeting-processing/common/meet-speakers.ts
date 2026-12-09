/**
 * Ghép nhãn tách giọng ("Người nói 2") với tên hiển thị trong Google Meet.
 *
 * Bot ghi lại lúc nào ô của ai trong Meet đang báo "đang nói" (mốc tính từ lúc
 * bắt đầu ghi âm). Mỗi nhãn lấy người có thời gian nói trùng với các câu của nhãn
 * nhiều nhất, khi người đó chiếm phần lớn và hơn hẳn người thứ hai. Một người có
 * thể ứng với nhiều nhãn (máy tách một giọng thành vài "người nói").
 */

export interface SpeakerTurn {
    name: string;
    startMs: number;
    endMs: number;
}

export interface LabeledSpan {
    speakerLabel: string;
    startMs: number;
    endMs: number;
}

export interface MeetSpeakerMatch {
    name: string;
    /** Phần thời gian nói của nhãn trùng với người này (0–1). */
    share: number;
}

/** Tối thiểu để tin: người dẫn đầu chiếm ≥ 50% thời gian của nhãn, ≥ 3 s, gấp 1,5 lần người thứ hai. */
const MIN_SHARE = 0.5;
const MIN_OVERLAP_MS = 3000;
const LEAD_RATIO = 1.5;

/** Chữ của icon Meet (keep_outline, visual_effects…) bản bot cũ đọc nhầm thành tên. */
const ICON_NAME = /^[a-z0-9]+(_[a-z0-9]+)+$/;

const overlap = (
    a: { startMs: number; endMs: number },
    b: { startMs: number; endMs: number },
) => Math.max(0, Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs));

export function matchMeetSpeakers(
    segments: LabeledSpan[],
    timeline: SpeakerTurn[] | null | undefined,
): Map<string, MeetSpeakerMatch> {
    const result = new Map<string, MeetSpeakerMatch>();
    const turns = (timeline ?? []).filter(
        (t) =>
            t &&
            typeof t.name === "string" &&
            t.name.trim() &&
            !ICON_NAME.test(t.name.trim()) &&
            t.endMs > t.startMs,
    );
    if (!turns.length) return result;

    const byLabel = new Map<
        string,
        { total: number; perName: Map<string, number> }
    >();
    for (const seg of segments) {
        if (!seg.speakerLabel || seg.endMs <= seg.startMs) continue;
        const row = byLabel.get(seg.speakerLabel) ?? {
            total: 0,
            perName: new Map(),
        };
        row.total += seg.endMs - seg.startMs;
        for (const turn of turns) {
            const ms = overlap(seg, turn);
            if (ms)
                row.perName.set(
                    turn.name.trim(),
                    (row.perName.get(turn.name.trim()) ?? 0) + ms,
                );
        }
        byLabel.set(seg.speakerLabel, row);
    }

    for (const [label, row] of byLabel) {
        const ranked = [...row.perName.entries()].sort((a, b) => b[1] - a[1]);
        if (!ranked.length || !row.total) continue;
        const [name, best] = ranked[0];
        const second = ranked[1]?.[1] ?? 0;
        const share = best / row.total;
        if (
            share >= MIN_SHARE &&
            best >= MIN_OVERLAP_MS &&
            best >= second * LEAD_RATIO
        ) {
            result.set(label, { name, share: Math.round(share * 100) / 100 });
        }
    }
    return result;
}
