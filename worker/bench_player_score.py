"""Benchmark of make_score.player_score: how right is a sheet made from played notes alone?

Run from backend/:  uv run --project worker python worker/bench_player_score.py [options]
  (no options)       synthetic benchmark of player_score, then the real songs
  --pieces NAME...   only these ground-truth pieces (synthetic part)
  --songs            only the real songs
  --holdout          only the hold-out pieces (synthetic; never part of the gate)
  --out FILE         also write every number as JSON

Synthetic: each ground-truth piece (real piano scores, first 64 bars, ties stripped, grace notes dropped) is
performed three ways, seeded: steady, drift (+-10% tempo), rubato (+-15%, phrase-end ritardandi, chord spread).
The performance has onset jitter, notes held 50-100% of their written length, and a 1-4 s lead-in. The sheet made
from it is aligned to the ground truth by one global shift and scale (0.5, 1 or 2; the best match count wins).
Every ratio below counts ground-truth notes, so a missing note is wrong in all of them:
  note       matched: same pitch at the same score position (1e-3 quarter)
  precision  matched / notes in the sheet (extra notes lower it)
  bar        matched, and at the same position in its bar (so meter and downbeat are right)
  length     matched, and of the same written length
  near       matched, and the length within a 16th of the written one (looser, for information)
  resync     for information only: note accuracy if the shift could change at each truth bar line, a change
             costing that bar's notes; it tells one slip from many
  meter      the sheet's first time signature (ground truth's in the header line), scale a is the one chosen
  moved      note onsets of the sheet that Verovio's timemap of the written MusicXML has nowhere: 0 unless Verovio
             plays a note at another position than it is written at
Overall = note-weighted over all renditions.

Real songs (data/songs, transposed as their sheets in data/sheets are; no ground truth):
  v50, v100    the gate, as the page plays it: note onsets in Verovio's own timemap of the written MusicXML whose
               position, through our timemap, is within 50 and within 100 ms of a recorded onset. Verovio also
               gives an onset to every note a tie leads to; those are left out, as nothing is struck there
  raw50/100    the same with them, so lower by the tied notes that no other note starts with
  round trip   input notes with a same-pitch sheet note whose position, through the timemap, is within 50 ms
  pitches      share of input pitches present in the sheet (counted per pitch)
  grid         sheet notes on the 16th or 8th-triplet grid or coarser
  tuplets, ties/note, measures, moved (as above), and Verovio errors/warnings/pages from rendering the MusicXML
"""

import argparse
import json
import subprocess
import tempfile
import zlib
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from music21 import corpus, meter, stream
from music21.common import opFrac

import make_score

BACKEND = Path(__file__).resolve().parents[1]
EXAMPLE_MIDI = Path.home() / "Desktop/sheet-compare/example/piano.mid"
MAX_BARS = 64
TOL = 1e-3  # quarters
SIXTEENTH = 0.25
RESYNC_SHIFTS = 60  # most common shifts tried
SCALES = (0.5, 1, 2)
KEY = 1e5  # a note's pitch times this plus its position in quarters is one sortable number
ROUND_TRIP = 0.05  # seconds
VEROVIO_TRIPS = (50, 100)  # milliseconds
TRIPS = [f"{name}_{ms}" for name in ("verovio", "verovio_raw") for ms in VEROVIO_TRIPS]
LOWEST, HIGHEST = 21, 108  # the piano

# name: (corpus path or MIDI file, parts to take, quarters per minute)
PIECES = {
    "bwv846": ("bach/bwv846", slice(None), 72),
    "maple_leaf_rag": ("joplin/maple_leaf_rag", slice(None), 100),
    "polonaise_op1n1": ("schumann_clara/polonaise_op1n1", slice(None), 112),
    "mazurka06-2": ("chopin/mazurka06-2", slice(None), 130),
    "cpebach_h186": ("cpebach/h186", slice(None), 90),
    "dichterliebe_no2": ("schumann_robert/dichterliebe_no2", slice(1, None), 76),  # its piano parts
    "piano.mid": (EXAMPLE_MIDI, slice(None), 120),
}
# not in the gate; --holdout runs only these
HOLDOUT = {
    "polonaise_op1n2": ("schumann_clara/polonaise_op1n2", slice(None), 112),
    "polonaise_op1n4": ("schumann_clara/polonaise_op1n4", slice(None), 112),
    "k545_exposition": ("mozart/k545", slice(None), 120),
}
# name: (tempo wander, ritardando at phrase ends, chord spread in s, onset jitter in s)
KINDS = {
    "steady": (0, 0, 0, 0.010),
    "drift": (0.10, 0, 0, 0.015),
    "rubato": (0.15, 0.25, 0.020, 0.020),
}


@dataclass
class Notation:
    """Notes as rows of (offset, pitch, length) in quarters, where bars start, and the first time signature."""

    notes: np.ndarray
    bars: np.ndarray
    meter: str

    def position(self, offsets: np.ndarray) -> np.ndarray:
        """Offsets within their bars."""
        index = np.searchsorted(self.bars, offsets + TOL, side="right") - 1
        return offsets - self.bars[np.maximum(index, 0)]


def sounding(score: stream.Score):
    """[offset, MIDI pitch, length, the note or chord it is first written in] of every note, in quarters: a tied note
    once and at its whole length, grace notes left out.

    Not with music21's stripTies, which loses notes where several voices of a bar have tied pieces.
    """
    for part in score.parts:
        flat = part.flatten()
        rows = []
        held = defaultdict(list)  # (pitch, where its tie ends): the rows of the notes tied on
        for written in flat.notes:
            if written.duration.isGrace:
                continue
            offset = opFrac(flat.elementOffset(written))
            end = opFrac(offset + written.quarterLength)
            for note in written.notes if written.isChord else [written]:
                tie = note.tie.type if note.tie else None
                tied = held[note.pitch.midi, offset] if tie in ("stop", "continue") else []
                if tied:
                    row = tied.pop()
                    row[2] += float(written.quarterLength)
                else:
                    row = [float(offset), note.pitch.midi, float(written.quarterLength), written]
                    rows.append(row)
                if tie in ("start", "continue"):
                    held[note.pitch.midi, end].append(row)
        yield from rows


def bar_starts(part: stream.Part, until: float = np.inf) -> np.ndarray:
    measures = list(part.getElementsByClass(stream.Measure))
    starts = [float(m.offset) for m in measures if m.offset < until]
    # a first measure that is short is a pick-up: its bar began before it
    first = measures[0]
    starts[0] -= max(0.0, float(first.barDuration.quarterLength - first.duration.quarterLength))
    return np.array(starts)


def notation_of(score: stream.Score, parts: slice = slice(None), max_bars: int | None = None) -> Notation:
    chosen = stream.Score()
    for part in list(score.parts)[parts]:
        chosen.insert(0, part)
    until = np.inf
    if max_bars:
        later = [m.offset for m in chosen.parts[0].getElementsByClass(stream.Measure) if m.number == max_bars + 1]
        until = float(later[0]) if later else np.inf
    rows = {(offset, pitch, length) for offset, pitch, length, _ in sounding(chosen) if offset < until}
    signs = chosen.recurse().getElementsByClass(meter.TimeSignature)
    return Notation(
        np.array(sorted(rows)).reshape(-1, 3),
        bar_starts(chosen.parts[0], until),
        signs[0].ratioString if signs else "?",
    )


def example_notation() -> Notation:
    tracks, _, times = make_score.read_midi(EXAMPLE_MIDI)
    rows = sorted({(float(o), p, float(n)) for track in tracks for o, n, p in track})
    sign = times[min(times)]
    length = float(sign.barDuration.quarterLength)
    return Notation(np.array(rows), np.arange(0, rows[-1][0] + length, length), sign.ratioString)


def ground_truth(name: str) -> Notation:
    source, parts, _ = (PIECES | HOLDOUT)[name]
    if isinstance(source, Path):
        return example_notation()
    return notation_of(corpus.parse(source), parts, MAX_BARS)


def perform(truth: Notation, bpm: int, kind: str, rng: np.random.Generator) -> dict:
    """The ground truth played as a notes.json: tempo changes, jitter, chord spread, shortened notes, lead-in."""
    wander, ritardando, spread, jitter = KINDS[kind]
    offsets, pitches, lengths = truth.notes.T
    grid = np.arange(0, (offsets + lengths).max() + 1, 1 / 24)
    slowdown = sum(
        np.sin(2 * np.pi * grid / rng.uniform(16, 64) + rng.uniform(0, 2 * np.pi)) for _ in range(3)
    ) * (wander / 3)
    bar = float(np.median(np.diff(truth.bars)))
    phrase = bar * rng.choice([4, 8])
    start = truth.bars[truth.bars >= 0][0]
    last_bar = np.clip(((grid - start) % phrase) / bar - (phrase / bar - 1), 0, 1)
    slowdown += ritardando * np.sin(np.pi * last_bar) ** 2
    seconds_per_quarter = 60 / bpm * (1 + slowdown)
    elapsed = np.concatenate([[0], np.cumsum((seconds_per_quarter[1:] + seconds_per_quarter[:-1]) / 2 * np.diff(grid))])
    at = lambda quarters: np.interp(quarters, grid, elapsed)  # noqa: E731
    onsets = at(offsets) + rng.normal(0, jitter, len(offsets))
    if spread:
        for chord in np.unique(offsets):
            members = np.flatnonzero(offsets == chord)
            ranked = members[np.argsort(pitches[members])]
            onsets[ranked] += np.linspace(0, rng.uniform(0, spread), len(ranked))
    onsets += rng.uniform(1, 4)
    held = np.maximum(0.04, (at(offsets + lengths) - at(offsets)) * rng.uniform(0.5, 1.0, len(offsets)))
    loudness = rng.uniform(0.3, 0.8, len(offsets)) + 0.1 * (truth.position(offsets) < TOL)
    notes = [
        {"t": round(float(t), 4), "d": round(float(d), 4), "p": int(p), "v": round(float(v), 4)}
        for t, d, p, v in sorted(zip(onsets, held, pitches, loudness, strict=True))
    ]
    return {"version": 1, "duration": round(max(n["t"] + n["d"] for n in notes), 4), "notes": notes, "pedals": []}


def hits(notes: np.ndarray, sheet: np.ndarray, scale: float, shift: float) -> int:
    """How many of the truth notes land on a note of the sorted `sheet` keys, once scaled and shifted."""
    wanted = notes[:, 1] * KEY + scale * notes[:, 0] + shift
    at = np.searchsorted(sheet, wanted - TOL)
    return int(np.sum((at < len(sheet)) & (sheet[np.minimum(at, len(sheet) - 1)] <= wanted + TOL)))


def best_alignment(truth: Notation, out: Notation) -> tuple[float, float]:
    """The scale and shift that make the most truth notes land on a sheet note of the same pitch."""
    sheet = np.sort(out.notes[:, 1] * KEY + out.notes[:, 0])

    spread = truth.notes[np.linspace(0, len(truth.notes) - 1, 12).astype(int)]
    candidates = {
        (scale, round(float(onset - scale * offset), 4))
        for scale in SCALES
        for offset, pitch, _ in spread
        for onset in out.notes[out.notes[:, 1] == pitch, 0]
    }
    return max(candidates, key=lambda candidate: hits(truth.notes, sheet, *candidate), default=(1, 0))


def pairs(wanted: np.ndarray, found: np.ndarray) -> list[tuple[int, int]]:
    """Each wanted number with the nearest unused found number within TOL, as indices."""
    pairs, j, order = [], 0, np.argsort(found)
    for i in np.argsort(wanted):
        while j < len(order) and found[order[j]] < wanted[i] - TOL:
            j += 1
        if j < len(order) and found[order[j]] <= wanted[i] + TOL:
            pairs.append((i, order[j]))
            j += 1
    return pairs


def resync(truth: Notation, out: Notation, scale: float, shift: float) -> int:
    """Truth notes found when the shift may change at each truth bar line, a change costing that bar's notes.

    The shifts tried are the common offsets between truth and sheet notes of one pitch, and the global one.
    """
    sheet = np.sort(out.notes[:, 1] * KEY + out.notes[:, 0])
    found = {}
    for pitch in np.unique(truth.notes[:, 1]):
        gaps = np.subtract.outer(out.notes[out.notes[:, 1] == pitch, 0], scale * truth.notes[truth.notes[:, 1] == pitch, 0])
        for gap, count in zip(*np.unique(gaps.round(4), return_counts=True), strict=True):
            found[gap] = found.get(gap, 0) + count
    shifts = sorted(sorted(found, key=found.get)[-RESYNC_SHIFTS:] + [round(shift, 4)])
    bar = np.maximum(np.searchsorted(truth.bars, truth.notes[:, 0] + TOL, side="right") - 1, 0)
    best = np.zeros(len(shifts))  # most notes found so far, ending with each shift
    for index in np.unique(bar):
        notes = truth.notes[bar == index]
        here = np.array([hits(notes, sheet, scale, s) for s in shifts])
        best = here + np.maximum(best, best.max() - len(notes))
    return int(best.max())


def evaluate(truth: Notation, out: Notation) -> dict:
    scale, shift = best_alignment(truth, out)
    wanted = truth.notes[:, 1] * KEY + scale * truth.notes[:, 0] + shift
    found = out.notes[:, 1] * KEY + out.notes[:, 0]
    matched = pairs(wanted, found)
    t, o = (np.array([pair[k] for pair in matched], dtype=int) for k in (0, 1))
    in_bar = np.abs(out.position(out.notes[o, 0]) - scale * truth.position(truth.notes[t, 0])) < TOL
    length_error = np.abs(out.notes[o, 2] - scale * truth.notes[t, 2])
    return {
        "truth": len(truth.notes),
        "sheet": len(out.notes),
        "note": len(matched),
        "bar": int(np.sum(in_bar)),
        "length": int(np.sum(length_error < TOL)),
        "near": int(np.sum(length_error <= SIXTEENTH + TOL)),
        "meter": out.meter,
        "scale": scale,
        "resync": resync(truth, out, scale, shift),
    }


def total(rows: list[dict]) -> dict:
    """Note-weighted ratios over renditions."""
    truth = sum(r["truth"] for r in rows)
    return {
        "note": sum(r["note"] for r in rows) / truth,
        "precision": sum(r["note"] for r in rows) / max(1, sum(r["sheet"] for r in rows)),
        "bar": sum(r["bar"] for r in rows) / truth,
        "length": sum(r["length"] for r in rows) / truth,
        "near": sum(r["near"] for r in rows) / truth,
        "resync": sum(r["resync"] for r in rows) / truth,
    }


def row_text(row: dict) -> str:
    if "error" in row:
        return f"{'FAILED ' + row['error'][:42]:>50}"
    r = total([row])
    return f"{r['note']:6.1%}{r['precision']:7.1%}{r['bar']:7.1%}{r['length']:7.1%}{r['near']:7.1%} {row['meter']:>5} a={row['scale']:g}{r['resync']:8.1%}{row['moved']:7}"


def synthetic(names: list[str], xml: Path) -> dict:
    """Results by (piece, kind). The performances are seeded by their names, so every run plays the same ones."""
    players = {}
    for name in names:
        truth = ground_truth(name)
        for kind in KINDS:
            rng = np.random.default_rng(zlib.crc32(f"{name}/{kind}".encode()))
            try:
                score, _ = make_score.player_score(perform(truth, (PIECES | HOLDOUT)[name][2], kind, rng))
                sheet = notation_of(score)
                players[name, kind] = evaluate(truth, sheet) | {"moved": moved(sheet.notes[:, 0], verovio(score, xml)["raw"])}
            except Exception as err:  # a crash is a zero, not a reason to hide the other pieces
                players[name, kind] = {"truth": len(truth.notes), "sheet": 0, "note": 0, "bar": 0, "length": 0, "near": 0, "resync": 0,
                                       "meter": "?", "scale": 1, "moved": 0, "error": repr(err)}
    return players


def report_synthetic(players: dict) -> dict:
    columns = f"{'note':>6}{'prec':>7}{'bar':>7}{'len':>7}{'near':>7}{'meter':>6} a{'resync':>8}{'moved':>7}"
    print(f"{'piece / performance':32}{columns}")
    for key, row in players.items():
        print(f"{key[0] + ' ' + key[1]:32}{row_text(row)}")
    r = total(list(players.values()))
    r["moved"] = sum(row["moved"] for row in players.values())
    print(f"OVERALL {'player_score':13} note {r['note']:.2%}  precision {r['precision']:.2%}  bar {r['bar']:.2%}  length {r['length']:.2%}  near {r['near']:.2%}  resync {r['resync']:.2%}  moved {r['moved']}")
    return {"player_score": r}


VEROVIO = """
import fs from 'node:fs';
import createVerovioModule from 'verovio/wasm';
import { VerovioToolkit } from 'verovio/esm';
const tk = new VerovioToolkit(await createVerovioModule());
const loaded = tk.loadData(fs.readFileSync(process.argv[1], 'utf8'));
const pages = tk.getPageCount();
const log = tk.getLog().split('\\n');
const tied = new Set([...tk.getMEI().matchAll(/<tie [^>]*endid="#([^"]*)"/g)].map(m => m[1]));
const onsets = tk.renderToTimemap().filter(e => e.on?.length);
console.log(JSON.stringify({loaded, pages, errors: log.filter(l => /error/i.test(l)).length,
  warnings: log.filter(l => /warning/i.test(l)).length,
  raw: onsets.map(e => e.qstamp), struck: onsets.filter(e => e.on.some(id => !tied.has(id))).map(e => e.qstamp)}));
"""


def verovio(score: stream.Score, xml: Path) -> dict:
    """What Verovio makes of the score, written to `xml` as the page gets it. The writer changes the score: read it first."""
    make_score.write_score(score, xml, "")
    shown = subprocess.run(
        ["node", "--input-type=module", "-e", VEROVIO, str(xml)], cwd=BACKEND.parent / "frontend", check=True, capture_output=True, text=True
    )
    return json.loads(shown.stdout)


def moved(offsets: np.ndarray, qstamps: list[float]) -> int:
    """How many of the sheet's note onsets, in quarters, Verovio has no onset at."""
    shown = np.array(sorted(qstamps))
    after = np.searchsorted(shown, offsets).clip(1, len(shown) - 1)
    return int(np.sum(np.minimum(np.abs(offsets - shown[after - 1]), np.abs(offsets - shown[after])) > TOL))


def timemap_seconds(anchors: np.ndarray, quarters: np.ndarray) -> np.ndarray:
    """Quarters to seconds, linear between anchors and along the end segments beyond them."""
    q, s = anchors.T
    seconds = np.interp(quarters, q, s)
    seconds = np.where(quarters < q[0], s[0] + (quarters - q[0]) * (s[1] - s[0]) / (q[1] - q[0]), seconds)
    return np.where(quarters > q[-1], s[-1] + (quarters - q[-1]) * (s[-1] - s[-2]) / (q[-1] - q[-2]), seconds)


def song_report(score: stream.Score, xml: Path, anchors: list, notes_file: dict, transpose: int) -> dict:
    notes = list(sounding(score))
    events = list({id(written): (offset, written) for offset, *_, written in notes}.values())
    heard = sorted((pitch, offset) for offset, pitch, *_ in notes)
    pitches = np.array([p for p, _ in heard])
    seconds = timemap_seconds(np.array(anchors), np.array([o for _, o in heard]))
    given = [(n["p"] + transpose, n["t"]) for n in notes_file["notes"] if LOWEST <= n["p"] + transpose <= HIGHEST]
    close = 0
    for pitch, t in given:
        near = seconds[pitches == pitch]
        close += bool(len(near)) and np.min(np.abs(near - t)) < ROUND_TRIP
    in_sheet = np.bincount(pitches, minlength=128)
    in_input = np.bincount([p for p, _ in given], minlength=128)
    quarters = np.array([o for o, _ in events])
    on_grid = np.isclose(quarters * 4, np.round(quarters * 4), atol=TOL) | np.isclose(quarters * 3, np.round(quarters * 3), atol=TOL)
    tied = sum(1 for n in score.recurse().notes if n.tie and n.tie.type == "start")
    measures = len(score.parts[0].getElementsByClass(stream.Measure))
    seen = verovio(score, xml)
    recorded = np.array(sorted(t for _, t in given))
    trips = {}
    for name, onsets in (("verovio", seen["struck"]), ("verovio_raw", seen["raw"])):
        shown = timemap_seconds(np.array(anchors), np.array(onsets))
        after = np.searchsorted(recorded, shown).clip(1, len(recorded) - 1)
        off = np.minimum(np.abs(shown - recorded[after - 1]), np.abs(shown - recorded[after]))
        trips |= {f"{name}_{ms}": float(np.mean(off <= ms / 1000)) for ms in VEROVIO_TRIPS}
    return {
        **trips,
        "round_trip": close / len(given),
        "pitches": int(np.minimum(in_sheet, in_input).sum()) / len(given),
        "grid": float(on_grid.mean()),
        "tuplets": sum(1 for _, n in events if n.duration.tuplets),
        "ties_per_note": tied / len(events),
        "measures": measures,
        "moved": moved(np.array([offset for offset, *_ in notes]), seen["raw"]),
        **{k: seen[k] for k in ("errors", "warnings", "pages")},
    }


def songs(xml: Path) -> dict:
    """Reports by song id."""
    players = {}
    for folder in sorted((BACKEND / "data/songs").iterdir()):
        notes_file = json.loads((folder / "notes.json").read_text())
        transpose = json.loads((BACKEND / "data/sheets" / folder.name / "meta.json").read_text()).get("transpose", 0)
        score, anchors = make_score.player_score(notes_file, transpose)
        players[folder.name[:8]] = song_report(score, xml, anchors, notes_file, transpose)
    return players


def report_songs(players: dict) -> None:
    print(f"{'song':10}{'v50   v100  raw50 raw100  round  pitches  grid  tuplet ties/n  bars moved  err warn pages':>91}")
    for song, r in players.items():
        print(f"{song:10}{''.join(f'{r[trip]:7.1%}' for trip in TRIPS)}{r['round_trip']:7.1%}{r['pitches']:8.1%}{r['grid']:7.1%}{r['tuplets']:6}{r['ties_per_note']:7.2f}"
              f"{r['measures']:6}{r['moved']:6}{r['errors']:4}{r['warnings']:5}{r['pages']:6}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--pieces", nargs="+", choices=PIECES)
    parser.add_argument("--songs", action="store_true")
    parser.add_argument("--holdout", action="store_true")
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    results = {}
    with tempfile.TemporaryDirectory() as tmp:
        xml = Path(tmp) / "score.musicxml"
        if not args.songs:
            players = synthetic(list(HOLDOUT) if args.holdout else args.pieces or list(PIECES), xml)
            results["synthetic"] = report_synthetic(players)
            results["renditions"] = {"player_score": {"/".join(key): row for key, row in players.items()}}
        if args.songs or not (args.pieces or args.holdout):
            players = songs(xml)
            report_songs(players)
            results["songs"] = {"player_score": players}
    if args.out:
        args.out.write_text(json.dumps(results, indent=1))


if __name__ == "__main__":
    main()
