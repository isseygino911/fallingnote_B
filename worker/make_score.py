"""Make MusicXML scores for the falling-note server.

Usage:
  make_score.py score <notes.json> <out_dir> --title T [--transpose SEMITONES]
      a two-staff piano score with DuET; writes <out_dir>/score.musicxml and <out_dir>/timemap.json
  make_score.py midi <in.mid> <out.musicxml>
      the same engine on a MIDI file, with an empty title and no time map
  make_score.py mxl <in.mxl> <out.musicxml>
      the score inside a compressed MusicXML file
"""
import argparse
import json
import signal
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
import zipfile
from bisect import bisect_left
from collections import defaultdict
from collections.abc import Callable, Iterable
from pathlib import Path

import mido
import numpy as np
from duet.config import CORE_SECONDS
from duet.midi import read_performance_midi

BAD_INPUT_EXIT = 2  # the user's file is unreadable, as opposed to a failure of ours (1)
MAX_CONTAINER_BYTES = 1_000_000
MAX_SCORE_BYTES = 100_000_000
TICKS_PER_BEAT = 480
TEMPO = 500_000  # microseconds per beat, so one second is 960 ticks
SUSTAIN_CC = 64


class BadInput(Exception):
    """The uploaded file cannot be read."""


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


def count_windows(onsets: np.ndarray) -> int:
    """How many windows DuET works through: it cuts the performance every CORE_SECONDS and skips a window no note starts in."""
    starts = np.arange(0.0, float(onsets.max()) + CORE_SECONDS, CORE_SECONDS)
    return sum(bool(((onsets >= start) & (onsets < start + CORE_SECONDS)).any()) for start in starts)


def report_windows(lines: Iterable[str], total: Callable[[], int]) -> None:
    """Prints `PROGRESS <0..1>` for each window in DuET's output, where a finished window is one line of JSON.

    `total` counts the windows; it is asked only once DuET has a window to show, so only for a MIDI file DuET can read.
    """
    done = windows = 0
    for line in lines:
        if line.startswith("{"):
            windows = windows or total()
            done += 1
            print(f"PROGRESS {done / windows}", flush=True)


def run_duet(midi: Path, out: Path) -> None:
    """`out` must not exist yet. The CPU beats the Apple GPU here: faster and less memory."""
    duet = [sys.executable, "-m", "duet", str(midi), "-o", str(out), "--device", "cpu"]
    with subprocess.Popen(duet, stdout=subprocess.PIPE, text=True) as process:
        try:
            report_windows(process.stdout, lambda: count_windows(read_performance_midi(midi)["ref_onset"]))
        except BaseException:
            # as subprocess.run does: DuET must not outlive a cancelled job
            process.kill()
            raise
    # DuET has already printed its own error
    if process.returncode != 0:
        sys.exit(1)


def finish_score(source: Path, out: Path, title: str) -> None:
    """Cleans DuET's score into `out` and gives it `title`."""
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


def read_member(archive: zipfile.ZipFile, name: str, limit: int) -> bytes:
    """A member's bytes; more than `limit` of them is a zip bomb, not a score."""
    with archive.open(name) as member:
        data = member.read(limit + 1)
    if len(data) > limit:
        raise BadInput(f"{name} is over {limit} bytes")
    return data


def read_mxl(mxl: Path) -> bytes:
    """The root MusicXML file of a compressed one, which META-INF/container.xml names."""
    try:
        with zipfile.ZipFile(mxl) as archive:
            container = read_member(archive, "META-INF/container.xml", MAX_CONTAINER_BYTES)
            rootfile = ET.fromstring(container).find(".//rootfile")
            return read_member(archive, rootfile.get("full-path"), MAX_SCORE_BYTES)
    except (zipfile.BadZipFile, KeyError, ET.ParseError, AttributeError) as err:
        # AttributeError: no <rootfile>, or one without a path
        raise BadInput(f"not a readable .mxl: {err!r}") from err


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


def make_score(args: argparse.Namespace) -> None:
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


def midi_score(args: argparse.Namespace) -> None:
    try:
        mido.MidiFile(args.midi)
    except (OSError, EOFError, ValueError, KeyError) as err:
        raise BadInput(f"not a readable MIDI file: {err!r}") from err
    with tempfile.TemporaryDirectory() as tmp:
        duet_out = Path(tmp) / "duet"
        run_duet(args.midi, duet_out)
        # no title: the page asks the user for one, and the input file's name is no use
        finish_score(duet_out / "score.musicxml", args.out, "")


def drop_chord_beams(root: ET.Element) -> None:
    """Keeps beams on a chord's first note only. Audiveris repeats them on the other notes, and Verovio then drops notes."""
    for note in root.iter("note"):
        if note.find("chord") is not None:
            for beam in note.findall("beam"):
                note.remove(beam)


def mxl_score(args: argparse.Namespace) -> None:
    try:
        root = ET.fromstring(read_mxl(args.mxl))
    except ET.ParseError as err:
        raise BadInput(f"not readable MusicXML: {err!r}") from err
    drop_chord_beams(root)
    ET.ElementTree(root).write(args.out, encoding="UTF-8", xml_declaration=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(required=True)
    score = commands.add_parser("score")
    score.add_argument("notes", type=Path)
    score.add_argument("out_dir", type=Path)
    score.add_argument("--title", required=True)
    score.add_argument("--transpose", type=int, default=0)
    score.set_defaults(run=make_score)
    midi = commands.add_parser("midi")
    midi.add_argument("midi", type=Path)
    midi.add_argument("out", type=Path)
    midi.set_defaults(run=midi_score)
    mxl = commands.add_parser("mxl")
    mxl.add_argument("mxl", type=Path)
    mxl.add_argument("out", type=Path)
    mxl.set_defaults(run=mxl_score)
    args = parser.parse_args()

    # exit through the handlers below when the server cancels the job, so DuET is killed and the temp directory removed
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
    try:
        args.run(args)
    except BadInput as err:
        print(err, file=sys.stderr)
        sys.exit(BAD_INPUT_EXIT)


if __name__ == "__main__":
    main()
