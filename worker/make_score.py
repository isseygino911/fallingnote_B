"""Make a two-staff piano score and its time map from NotesFile JSON with DuET.

Usage: make_score.py <notes.json> <out_dir> --title T [--transpose SEMITONES]
Writes <out_dir>/score.musicxml and <out_dir>/timemap.json.
"""
import argparse
import json
import signal
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from bisect import bisect_left
from collections import defaultdict
from pathlib import Path

import mido
import numpy as np
from duet.midi import read_performance_midi

TICKS_PER_BEAT = 480
TEMPO = 500_000  # microseconds per beat, so one second is 960 ticks
SUSTAIN_CC = 64


def ticks(seconds: float) -> int:
    return round(seconds * TICKS_PER_BEAT * 1_000_000 / TEMPO)


def write_midi(notes_file: dict, midi: Path, transpose: int = 0) -> None:
    """Writes the performance as DuET wants it: one track, with the sustain pedal, every note shifted by `transpose` semitones."""
    events = []  # (tick, order, message); order puts note-offs before note-ons at the same tick
    for n in notes_file["notes"]:
        velocity = max(1, min(127, round(n["v"] * 127)))
        on = ticks(n["t"])
        # a note too short for a tick would otherwise end before it starts
        off = max(ticks(n["t"] + n["d"]), on + 1)
        events.append((on, 1, mido.Message("note_on", note=n["p"] + transpose, velocity=velocity)))
        events.append((off, 0, mido.Message("note_off", note=n["p"] + transpose, velocity=0)))
    for p in notes_file["pedals"]:
        events.append((ticks(p["t"]), 1, mido.Message("control_change", control=SUSTAIN_CC, value=127)))
        events.append((ticks(p["t"] + p["d"]), 0, mido.Message("control_change", control=SUSTAIN_CC, value=0)))
    events.sort(key=lambda e: e[:2])

    track = mido.MidiTrack([mido.MetaMessage("set_tempo", tempo=TEMPO, time=0)])
    last = 0
    for tick, _, message in events:
        track.append(message.copy(time=tick - last))
        last = tick
    file = mido.MidiFile(ticks_per_beat=TICKS_PER_BEAT)
    file.tracks.append(track)
    file.save(midi)


def run_duet(midi: Path, out: Path) -> None:
    """`out` must not exist yet. The CPU beats the Apple GPU here: faster and less memory."""
    duet = [sys.executable, "-m", "duet", str(midi), "-o", str(out), "--device", "cpu"]
    # DuET has already printed its own error
    if subprocess.run(duet, stdout=subprocess.DEVNULL).returncode != 0:
        sys.exit(1)


def finish_score(source: Path, out: Path, title: str) -> None:
    tree = ET.parse(source)
    root = tree.getroot()
    if root.find("part/measure/attributes/key") is None:
        sys.exit("DuET's score has no key signature in its first measure")
    # DuET titles the score after its input file
    root.find("work/work-title").text = title
    for measure in root.iter("measure"):
        # DuET writes some pedal markings that Verovio rejects
        for direction in measure.findall("direction"):
            if direction.find("direction-type/pedal") is not None:
                measure.remove(direction)
    tree.write(out, encoding="UTF-8", xml_declaration=True)


def longest_increasing(anchors: list[list[float]]) -> list[list[float]]:
    """The most anchors that can stay with their seconds strictly increasing, so one mistimed anchor costs only itself."""
    ends = []  # ends[k]: index of the anchor with the lowest seconds that ends an increasing run of k + 1 anchors
    end_seconds = []
    previous = []  # for each anchor, the index of the one before it in its run
    for index, (_, seconds) in enumerate(anchors):
        k = bisect_left(end_seconds, seconds)
        previous.append(ends[k - 1] if k else None)
        ends[k:k + 1] = [index]
        end_seconds[k:k + 1] = [seconds]
    kept = []
    index = ends[-1] if ends else None
    while index is not None:
        kept.append(anchors[index])
        index = previous[index]
    return kept[::-1]


def timemap(quarters, onsets, is_grace) -> list[list[float]]:
    """Anchors [quarter, seconds], strictly increasing in both, tying score positions to the recording.

    Takes each note's score position in quarters, its onset in the recording in seconds, and whether it is a grace note.
    """
    seconds_at = defaultdict(list)
    for quarter, seconds, grace in zip(quarters, onsets, is_grace, strict=True):
        # a grace note sounds before the position it is written at
        if not grace:
            seconds_at[round(float(quarter), 6)].append(seconds)
    anchors = longest_increasing(
        [[quarter, round(float(np.median(seconds_at[quarter])), 4)] for quarter in sorted(seconds_at)]
    )
    if len(anchors) < 2:
        sys.exit(f"the score cannot be tied to the recording: {len(anchors)} usable time anchors, at least 2 needed")
    return anchors


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("notes", type=Path)
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("--title", required=True)
    parser.add_argument("--transpose", type=int, default=0)
    args = parser.parse_args()

    # exit through the handlers below when the server cancels the job, so DuET is killed and the temp directory removed
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))

    with tempfile.TemporaryDirectory() as tmp:
        midi = Path(tmp) / "performance.mid"
        duet_out = Path(tmp) / "duet"
        write_midi(json.loads(args.notes.read_text()), midi, args.transpose)
        run_duet(midi, duet_out)
        finish_score(duet_out / "score.musicxml", args.out_dir / "score.musicxml", args.title)
        score = np.load(duet_out / "score.npz")
        # DuET's score notes are index-aligned with the performance notes it read; column 1 is the onset in quarters
        anchors = timemap(score["notes"][:, 1], read_performance_midi(midi)["ref_onset"], score["is_grace"])
    (args.out_dir / "timemap.json").write_text(json.dumps(anchors))


if __name__ == "__main__":
    main()
