"""Make MusicXML scores for the falling-note server.

Usage:
  make_score.py score <notes.json> <out_dir> --title T [--transpose SEMITONES]
      a two-staff piano score of a performance, with beat tracking and music21; writes <out_dir>/score.musicxml and
      <out_dir>/timemap.json
  make_score.py key <notes.json>
      the key of a performance, the one its score opens in, as JSON {"tonic": 0-11, "mode": "major" or "minor"}
  make_score.py midi <in.mid> <out.musicxml>
      a two-staff piano score of a MIDI file with music21, with an empty title and no time map
  make_score.py mxl <in.mxl> <out.musicxml>
      the score inside a compressed MusicXML file
"""
import argparse
import json
import signal
import sys
import tempfile
import xml.etree.ElementTree as ET
import zipfile
from bisect import bisect_left, bisect_right
from collections import defaultdict, deque
from fractions import Fraction
from functools import cache
from itertools import product
from math import ceil, floor
from pathlib import Path
from statistics import mean

import mido
import numpy as np
from music21 import chord, clef, key, layout, metadata, meter, pitch, stream
from music21.common import opFrac
from music21.exceptions21 import Music21Exception

BAD_INPUT_EXIT = 2  # the user's file is unreadable, as opposed to a failure of ours (1)
MAX_CONTAINER_BYTES = 1_000_000
MAX_SCORE_BYTES = 100_000_000
MIDDLE_C = 60
LOWEST_KEY, HIGHEST_KEY = 21, 108  # of a piano
MAX_QUARTERS = 20_000  # of a score; music21 slows with every bar, and a MIDI file can claim any length
MAX_CHORDS = 10_000  # of a performance, about half an hour of busy playing: that many take two minutes and 1.4 GB to place
DRUM_CHANNEL = 9  # General MIDI's percussion
GRID_STEPS = (8, 6)  # per quarter: 32nd notes, and sixteenth-note triplets
SHORTEST = Fraction(1, 64)  # quarters; no note or rest is cut at a finer point of its bar
Note = tuple[Fraction, Fraction, int]  # offset and length in quarters, MIDI pitch
ANCHORS_PER_SECOND = 10_000  # the time map's seconds are rounded to these
# what follows is tuned on bench_player_score.py: run it again before changing any of it
CHORD_GAP = 0.035  # seconds; notes struck closer together than this are one chord
FRAME = 0.01  # seconds; the step of the onset strength
ONSET_WIDTH = 2  # frames; how far an onset spreads in the onset strength
PULSES = np.geomspace(0.25, 1.3, 167)  # seconds between the pulses tried, 1% apart
PULSE_PARTS = (1, 2, 3, 4)  # the chords keep time with a pulse and with these many parts of it
LOCAL_WIDTH = 1.0  # seconds; how far from a moment a chord still counts for much in the tempo there
LOCAL_HOP = 0.5  # seconds between the moments a local tempo is found at
LOCAL_INERTIA = 0.01  # cost of the local tempo changing by 1% between two moments, squared with the change
LOCAL_BAND = 1.4  # times the middle pulse of a piece, and that part of it: how far its pulses go
PULSE_FRAMES = 48  # frames a pulse is given where time is counted in pulses
PULSE_LEVELS = (1 / 3, 1 / 2, 2 / 3, 1, 4 / 3, 3 / 2, 2, 3, 4)  # pulses a beat can be
LAG_SLACK = 0.03  # of the time between two moments: what the local pulses are off by over it
USUAL_BEAT = 0.5  # seconds
BEAT_OCTAVES = 1.0  # how far from the usual one a beat length is still likely
BEAT_OVER_PART = 0.95  # of how like itself the performance is after another number of parts: at least as like itself after a beat
TATUMS = 24  # score positions in a beat: its eighths and its sixths are both whole numbers of them
FAMILY_STEPS = (3, 4)  # tatums between the places of a beat divided in two, and of one divided in three
SLOT_PLACES = np.concatenate([np.arange(0, TATUMS, step) for step in FAMILY_STEPS])  # a slot is a place in a beat of a family
SLOT_FAMILIES = np.repeat((0, 1), [TATUMS // step for step in FAMILY_STEPS])
NO_SLOT = len(SLOT_PLACES)
SLOT_AT = np.full((len(FAMILY_STEPS), TATUMS), NO_SLOT)  # for each family and place
SLOT_AT[SLOT_FAMILIES, SLOT_PLACES] = np.arange(NO_SLOT)
TEMPO_STEP = 1.02  # from one tempo around the local one to the next slower one
TEMPO_STEPS = 12  # of them on either side of the local tempo
TEMPO_TURN = 8  # tempo steps the tempo can change by between two chords
TEMPO_DRIFT = 5.0  # tempo steps the tempo usually changes by over a beat; over more beats, the root of them times as many
MIN_DRIFT_BEATS = 0.25  # two chords closer than this still let the tempo change as much
TEMPO_PULL = 0.5  # cost a beat of the slowest tempo around the local one, squared with how far from it
RUSH_PULL = 4.0  # and of the fastest: a player slows down for a moment, and hardly ever rushes
MIN_WEIGHT = 0.5  # of a chord, where the usual chord weighs 1
MAX_WEIGHT = 2.0  # of a chord
MAX_DEPTH = 2.0  # octaves a bass counts as deep, at the most
BASS_LIFT = 3.0  # cost of a bass off the beat, for each octave of depth
BASS_REACH = 1.0  # the most a tatum's cost counts for in that
LINE_BEND = 1.35  # times how late the chords are found: how late they are struck, as the line of time bends towards them
TIMINGS = (0.008, 0.025)  # seconds; how far off the line of time a chord is usually struck, at the least and at the most
LATE_STEP = 0.006  # seconds between the latenesses told apart
MAX_LATE = 15  # steps a chord can be struck off the line
AWAY_BEAT = 1.5  # cost of a beat divided the other way than the piece's beats are, after one divided their way
# for a beat divided in two and for one divided in three, positions in a beat: what a chord costs on that grid and no coarser one
SIMPLE_GRIDS = ({1: 0.0, 2: 0.6, 4: 1.5, 8: 3.5}, {1: 0.0, 2: 0.6, 3: 3.0, 6: 4.5})
TRIPLET_GRIDS = ({1: 0.0, 2: 0.6, 4: 1.5, 8: 5.5}, {1: 0.0, 2: 0.6, 3: 2.0, 6: 3.5})  # of a piece with triplets
FINE_GRIDS = ({1: 0.0, 2: 0.6, 4: 1.5, 8: 3.5}, {1: 0.0, 2: 0.6, 3: 5.0, 6: 6.5})  # of one with notes of an eighth of a beat
COMPOUND_GRIDS = ({1: 0.0, 2: 3.0, 4: 4.5, 8: 6.0}, {1: 0.0, 3: 0.6, 6: 1.5})
FASTEST = 0.055  # seconds from a note to the next on a grid
FINE_SHARE = 0.1  # of the chords on eighths of a beat: more make half the beat the beat
COMPOUND_SHARE = 0.35  # of the beats with notes: this many in thirds, each next to another, make the beat a dotted one
SLOW_BEAT = 0.9  # seconds; a beat this long is a dotted one with half as many of its like in thirds
FAST_BEAT = 0.4  # seconds; beats this short in groups of three are eighths
MAX_BAR = 6  # beats, at the most
FOUR_LEADS = (0.95, 1.1)  # times the lead of bars of two that bars of four need, of plain beats and of dotted ones
NEW_HARMONY = 4.0  # what a beat of all new notes adds to its sounding like the first of a bar
LEGATO = 0.5  # a note held this share of the way to the next one is written as reaching it
LEGATO_LATE = 0.12  # seconds; a note let go this long after the next one is struck is still written as reaching it
SNAP_BACK = 0.09  # seconds; a note let go this long after an eighth or a beat is written as ending on it
KEY_BARS = 8  # bars a key is found over, and so the fewest it holds for
KEY_MARGIN = 0.1  # of music21's fit of a key to notes: how much better than the key in force another fits to take over
RUN_BEATS = (4, 2, 1)  # beats a run of even notes that no grid has can take
RUN_PARTS = (13, 11, 7, 5)  # even parts such a run divides them in
RUN_SLOWEST = 0.18  # seconds from a note of such a run to the next: slower even notes keep a time of their own
RUN_EVEN = 0.16  # of a part: how far off a line of even parts the notes of a run are struck, at the most
RUN_OVER_GRID = 0.7  # and of how far off the line of their places on the grids
RUN_ENDS = 0.4  # of a part: how far the line of even parts is from the line of time where the run starts and ends
HELD_OVER = 1  # beats a note is held past the next one on its staff for it to be a line of its own, not part of its chord
SILENCE = 1  # beats from a chord's end to the next note for the gap to be written as a rest
TIE_SLACK = 0.25  # beats a note let go after a bar line can still be written as stopping on it


class BadInput(Exception):
    """The uploaded file cannot be read."""


def finish_score(source: Path, out: Path, title: str) -> None:
    """Writes a music21 score into `out` with `title`."""
    tree = ET.parse(source)
    root = tree.getroot()
    if root.find("part/measure/attributes/key") is None:
        sys.exit("the score has no key signature in its first measure")
    root.find("work/work-title").text = title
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


def snapped(quarters: Fraction) -> Fraction:
    """The nearest point of the grids of 32nd notes and of sixteenth-note triplets."""
    return min((Fraction(round(quarters * steps), steps) for steps in GRID_STEPS), key=lambda point: abs(point - quarters))


def file_key(name: str) -> key.Key:
    """The key mido names like "Bb" or "F#m"."""
    tonic = name.removesuffix("m")
    return key.Key(tonic.replace("b", "-"), "major" if tonic == name else "minor")


def read_midi(midi: Path) -> tuple[list[list[Note]], dict[Fraction, key.Key], dict[Fraction, meter.TimeSignature]]:
    """Each track's notes, and the file's key and time signatures by the offset they are at. All on the grid.

    A key struck again while held gives two notes: each release ends the oldest note still sounding on that key.
    """
    try:
        file = mido.MidiFile(midi)
    except (OSError, EOFError, ValueError, IndexError, mido.KeySignatureError) as err:
        raise BadInput(f"not a readable MIDI file: {err!r}") from err
    if file.ticks_per_beat <= 0:
        # a negative number gives the timing in frames per second, which says nothing about beats
        raise BadInput("SMPTE timing is not supported")
    tracks = []
    signs = {"key_signature": [], "time_signature": []}  # (tick, message)

    def quarters(ticks: int) -> Fraction:
        return snapped(Fraction(ticks, file.ticks_per_beat))

    for track in file.tracks:
        tick = last = 0  # `last`: of a note message, as a track can idle for any time before it ends
        held = defaultdict(deque)  # for each (channel, pitch), the ticks its sounding notes started at
        spans = []  # (start tick, end tick, pitch)
        for message in track:
            tick += message.time
            if message.type in signs:
                signs[message.type].append((tick, message))
            elif message.type in ("note_on", "note_off") and message.channel != DRUM_CHANNEL:
                last = tick
                starts = held[message.channel, message.note]
                if message.type == "note_on" and message.velocity:
                    starts.append(tick)
                elif starts:
                    spans.append((starts.popleft(), tick, message.note))
        # a note that is never released lasts to the last note message of its track
        spans += [(start, last, pitch) for (_, pitch), starts in held.items() for start in starts]
        # the end is snapped as the start is, so that a note still ends where the next one starts
        notes = [(quarters(start), quarters(end) - quarters(start), pitch) for start, end, pitch in spans]
        # a note snapped to no length would be written as a grace note
        tracks.append([note for note in notes if note[1] > 0])

    keys, times = (sorted(found, key=lambda sign: sign[0]) for found in signs.values())
    return (
        tracks,
        {quarters(tick): file_key(message.key) for tick, message in keys},
        {quarters(tick): meter.TimeSignature(f"{message.numerator}/{message.denominator}") for tick, message in times},
    )


def hands(tracks: list[list[Note]]) -> list[list[Note]]:
    """Each staff's notes, the treble staff first.

    Two tracks are taken as the two hands. Any other number says nothing about hands, so the notes split at middle C.
    """
    tracks = [track for track in tracks if track]
    if len(tracks) == 2:
        return sorted(tracks, key=lambda track: -mean(pitch for *_, pitch in track))
    notes = [note for track in tracks for note in track]
    return [[note for note in notes if (note[2] >= MIDDLE_C) == treble] for treble in (True, False)]


def bar_line(times: list[tuple[Fraction, meter.TimeSignature]], offset: Fraction) -> Fraction:
    """The first bar line at or after `offset`."""
    start, sign = times[bisect_right(times, offset, key=lambda change: change[0]) - 1]
    bar = Fraction(sign.barDuration.quarterLength)
    return start + ceil((offset - start) / bar) * bar


def on_bar_lines(times: dict[Fraction, meter.TimeSignature]) -> list[tuple[Fraction, meter.TimeSignature]]:
    """The time signatures in order from 4/4, each with the bar line it starts at.

    One that falls inside a bar starts at the next bar line, as it cannot change the bar it is in.
    """
    result = {Fraction(0): meter.TimeSignature("4/4")}
    for offset, sign in sorted(times.items()):
        result[bar_line(list(result.items()), offset)] = sign
    return list(result.items())


def key_changes(
    keys: dict[Fraction, key.Key], times: list[tuple[Fraction, meter.TimeSignature]]
) -> list[tuple[Fraction, key.Key]]:
    """The keys in order, each with the bar line it starts at; the first holds from the start.

    One that falls inside a bar starts at the next bar line, as music21 takes a bar's accidentals from the key it starts in.
    A file can state the key it is already in, which is no change.
    """
    lines = {}
    for offset, sign in sorted(keys.items()):
        lines[bar_line(times, offset) if lines else Fraction(0)] = sign
    changes = list(lines.items())
    return [change for previous, change in zip([(None, None), *changes], changes) if change[1] != previous[1]]


def estimated_key(notes: list[Note]) -> key.Key:
    sounding = stream.Stream()
    for offset, length, midi in notes:
        sounding.insert(offset, chord.Chord([midi], quarterLength=length))
    return sounding.analyze("key")


def spellings(signature: key.Key) -> dict[int, str]:
    """The key's name for each of the twelve pitch classes.

    A note of its scale has the scale's name, and a minor scale also has its raised sixth and seventh.
    Any other note takes a flat in a flat key and a sharp in a sharp key.
    """
    names = {}
    for pitch_class in range(12):
        chromatic = pitch.Pitch(pitch_class)
        if chromatic.alter * signature.sharps < 0:
            chromatic.getEnharmonic(inPlace=True)
        names[pitch_class] = chromatic.name
    raised = signature.parallel.pitches[5:7] if signature.mode == "minor" else []
    return names | {p.pitchClass: p.name for p in [*signature.pitches, *raised]}


def spelled(midi: int, name: str) -> pitch.Pitch:
    result = pitch.Pitch(name, octave=midi // 12 - 1)
    # a C flat or a B sharp is written in the octave next to the one it sounds in
    result.octave += (midi - result.midi) // 12
    return result


def staff(
    notes: list[Note],
    staff_clef: clef.Clef,
    keys: list[tuple[Fraction, key.Key]],
    times: list[tuple[Fraction, meter.TimeSignature]],
) -> stream.PartStaff:
    """A staff with the signatures at their offsets. Notes that start and end together become one chord."""
    result = stream.PartStaff()
    result.insert(0, staff_clef)
    for offset, sign in [*keys, *times]:
        result.insert(offset, sign)
    key_starts = [offset for offset, _ in keys]
    names = [spellings(signature) for _, signature in keys]
    chords = defaultdict(set)  # a set, as a file can have the same note twice
    for offset, length, midi in notes:
        chords[offset, length].add(midi)
    for (offset, length), pitches in chords.items():
        in_force = names[bisect_right(key_starts, offset) - 1]
        result.insert(offset, chord.Chord([spelled(midi, in_force[midi % 12]) for midi in pitches], quarterLength=length))
    return result


def halves(number: int) -> bool:
    """Whether a denominator is of halves alone: 1, 2, 4, ..."""
    return number & (number - 1) == 0


def one_value(start: Fraction, end: Fraction) -> bool:
    """Whether what lasts from `start` to `end` in its bar can be written as it is.

    It can between two points of halves of a quarter, and with a point in thirds when it is one or two of the three
    parts of a triplet no longer than a quarter. Any other point is of a run, whose parts are whole already.
    """
    denominators = start.denominator, end.denominator
    if all(map(halves, denominators)) or not all(halves(d) or d % 3 == 0 and halves(d // 3) for d in denominators):
        return True
    length = end - start
    for part in (length, length / 2):
        triplet = 3 * part
        if triplet.numerator == 1 and halves(triplet.denominator) and start % part == 0 and end <= (start // triplet + 1) * triplet:
            return True
    return False


def cuts(start: Fraction, end: Fraction) -> list[Fraction]:
    """Where what lasts from `start` to `end` in its bar is cut, for each piece to be written as one value.

    music21 writes a length it has no value for, like the 5/12 of a quarter from a triplet eighth to the fourth
    sixteenth of a beat, as a tuplet of its own, which Verovio then plays at another length. Each cut is at the
    strongest point of the bar there is inside.
    """
    if one_value(start, end):
        return []
    step = Fraction(1 << ceil(end - start).bit_length())  # of halves, and at least as long: any stronger point inside is its too
    while step >= SHORTEST:
        cut = (start // step + 1) * step
        if cut < end:
            return [*cuts(start, cut), cut, *cuts(cut, end)]
        step /= 2
    return []


def mark_tuplets(notes: stream.Stream) -> None:
    """Marks where the tuplets of a bar or of a voice start and stop: a group stops at the first point of halves of a quarter.

    Not with music21's makeTupletBrackets, which lets a group of triplets run over a beat. The beam stops at the beat,
    and Verovio then plays the notes up to the end of the beam as parts of the tuplet.
    """
    group = []
    for element in notes.notesAndRests:
        group += element.duration.tuplets[:1]
        if group and (not element.duration.tuplets or halves(Fraction(opFrac(element.offset + element.quarterLength)).denominator)):
            marks = ["start", *[None] * (len(group) - 2), "stop"] if len(group) > 1 else ["startStop"]
            for tuplet, mark in zip(group, marks):
                tuplet.type = mark
            group = []


def piano_score(
    treble: list[Note],
    bass: list[Note],
    keys: list[tuple[Fraction, key.Key]],
    times: list[tuple[Fraction, meter.TimeSignature]],
) -> stream.Score:
    """One piano part of two staves, treble above bass. The key is estimated when `keys` has none."""
    notes = treble + bass
    if not notes:
        raise BadInput("there are no notes to write")
    end = max(offset + length for offset, length, _ in notes)
    if end > MAX_QUARTERS:
        raise BadInput("the score would be too long")
    keys = keys or [(Fraction(0), estimated_key(notes))]
    # a change after the last note would add bars for nothing
    keys, times = ([change for change in changes if change[0] < end] for changes in (keys, times))
    staves = [staff(treble, clef.TrebleClef(), keys, times), staff(bass, clef.BassClef(), keys, times)]
    # empty metadata, or music21 names the score "Music21 Fragment" and itself as the composer
    score = stream.Score([metadata.Metadata(title="", composer=""), *staves, layout.StaffGroup(staves, symbol="brace")])
    for part in staves:
        part.makeVoices(inPlace=True, fillGaps=False)
        # the time range gives a staff without notes its measures, up to the bar the last note ends in
        part.makeMeasures(inPlace=True, refStreamOrTimeRange=[0, end])
        # before the ties, as makeNotation does: a tied note's accidental would pass for all accidentals being made
        part.makeAccidentals(inPlace=True)
        # cuts the notes at the bar lines, so that a rest fills only what a note held over leaves of a bar
        part.makeTies(inPlace=True)
        for measure in part[stream.Measure]:
            measure.makeRests(inPlace=True, fillGaps=True, timeRangeFromBarDuration=True)
            # only the first voice's rests are worth reading
            for voice in measure.voices[1:]:
                for rest in voice.getElementsByClass("Rest"):
                    rest.style.hideObjectOnPrint = True
            for voice in list(measure.voices) or [measure]:
                for element in list(voice.notesAndRests):
                    # music21 has a length in thirds as a rounded number
                    start, length = (Fraction(opFrac(quarters)) for quarters in (element.offset, element.quarterLength))
                    # from the last cut, as each leaves the element with what is before it
                    for cut in reversed(cuts(start, start + length)):
                        voice.insert(cut, element.splitAtQuarterLength(cut - start)[1])
    for bars in zip(*(part[stream.Measure] for part in staves)):
        # music21 writes its own voice numbers, which start at 0 and are the same on both staves
        for number, voice in enumerate((voice for bar in bars for voice in bar.voices), start=1):
            voice.id = number
    # the rest of what makeNotation and the writer do. They are kept from it, the writer by writing the score as it is:
    # both join and cut tuplets again, into lengths with no value, and the writer leaves tuplets unmarked, which
    # Verovio then plays at their plain lengths
    for part in staves:
        part.makeBeams(inPlace=True)
    score.splitAtDurations(recurse=True)
    for bar in score[stream.Measure]:
        for notes in [bar, *bar.voices]:
            mark_tuplets(notes)
    return score


def write_score(score: stream.Score, out: Path, title: str) -> None:
    """Writes a score of piano_score as it is. The writer changes the score it is given, which is of no use after."""
    with tempfile.TemporaryDirectory() as tmp:
        source = Path(tmp) / "score.musicxml"
        score.write("musicxml", fp=source, makeNotation=False)
        finish_score(source, out, title)


def midi_score(args: argparse.Namespace) -> None:
    try:
        tracks, keys, times = read_midi(args.midi)
        times = on_bar_lines(times)
        score = piano_score(*hands(tracks), key_changes(keys, times), times)
    except Music21Exception as err:
        # a time signature music21 has no bar for, for one
        raise BadInput(f"the MIDI file cannot be written as a score: {err!r}") from err
    # no title: the page asks the user for one, and the input file's name is no use
    write_score(score, args.out, "")


def played_notes(notes_file: dict, transpose: int) -> np.ndarray:
    """A row of onset and end in seconds, pitch and velocity for each note a piano has once shifted by `transpose`, by onset."""
    rows = sorted(
        (n["t"], n["t"] + n["d"], n["p"] + transpose, n["v"]) for n in notes_file["notes"] if LOWEST_KEY <= n["p"] + transpose <= HIGHEST_KEY
    )
    if not rows:
        raise BadInput("the performance has no notes")
    return np.array(rows)


def chords(
    onsets: np.ndarray, ends: np.ndarray, pitches: np.ndarray, velocities: np.ndarray
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """The chord each note is in; and of each chord: when it is struck, its weight, and how many octaves deep its bass is.

    More, louder and longer notes weigh more; the usual chord weighs 1. A bass is deep by how far it is under most basses.
    """
    chord_of = np.cumsum(np.diff(onsets, prepend=onsets[0]) > CHORD_GAP)
    weights = np.bincount(chord_of, (0.5 + velocities) * (0.5 + np.minimum(ends - onsets, 2)))
    lowest = np.full(chord_of[-1] + 1, np.inf)
    np.minimum.at(lowest, chord_of, pitches)
    return (
        chord_of,
        np.bincount(chord_of, onsets) / np.bincount(chord_of),
        np.clip(weights / np.median(weights), MIN_WEIGHT, MAX_WEIGHT),
        np.clip((np.percentile(lowest, 25) - lowest) / 12, 0, MAX_DEPTH),
    )


Grids = tuple[dict[int, float], dict[int, float]]


def off_beat_costs(weights: np.ndarray, depths: np.ndarray, beats: np.ndarray, grids: Grids) -> np.ndarray:
    """What each chord costs in each slot.

    A slot costs what the coarsest grid it is on does; `grids` has, for each family, the cost of each grid by its
    positions in a beat, the coarsest first. A grid too fine for fingers at the chord's local beat is not used.
    A heavier chord costs more off the beat, and a deep bass more again, though no more for being far off it:
    the bass keeps the beat, and the time it is struck says where it is.
    """
    costs = np.full((len(weights), NO_SLOT), np.inf)
    for family, family_grids in enumerate(grids):
        for grid, cost in reversed(family_grids.items()):
            on_grid = (SLOT_FAMILIES == family) & (SLOT_PLACES % (TATUMS // grid) == 0)
            costs[:, on_grid] = np.where(beats / grid >= FASTEST, cost, np.inf)[:, None]
    return weights[:, None] * costs + BASS_LIFT * depths[:, None] * np.minimum(costs, BASS_REACH)


def onset_strength(struck: np.ndarray, weights: np.ndarray) -> np.ndarray:
    """How much is struck in each frame from the first chord on."""
    strength = np.zeros(int((struck[-1] - struck[0]) / FRAME) + 3 * ONSET_WIDTH + 1)
    np.add.at(strength, np.round((struck - struck[0]) / FRAME).astype(int), weights)
    reach = np.arange(-3 * ONSET_WIDTH, 3 * ONSET_WIDTH + 1)
    return np.convolve(strength, np.exp(-0.5 * (reach / ONSET_WIDTH) ** 2), "same")


def likeness(strength: np.ndarray) -> np.ndarray:
    """How like itself the strength is after each number of frames, however few frames are left to compare."""
    alike = np.fft.irfft(abs(np.fft.rfft(strength, 2 * len(strength))) ** 2)[: len(strength)]
    return alike / np.maximum(len(strength) - np.arange(len(strength)), len(strength) / 4)


def beats_per_pulse(struck: np.ndarray, weights: np.ndarray, pulses: np.ndarray) -> float:
    """How many of the local pulses, in seconds at each chord, make a beat.

    Counted in pulses the tempo is steady, so the performance is like itself a beat later, and two, three and four
    beats later, which tells a beat from a mere run of even notes. Two of a beat's three parts are no beat, nor are
    three of its two or four: the performance is more like itself after the others. And the nearer the usual beat,
    the likelier.
    """
    at = np.concatenate([[0], np.cumsum(np.diff(struck) / ((pulses[1:] + pulses[:-1]) / 2))])
    alike = likeness(onset_strength(at * PULSE_FRAMES * FRAME, weights))

    def alike_after(later: float) -> float:
        """After so many pulses, give or take what the local pulses are off by then. Too soon, and an onset is still itself."""
        lag = later * PULSE_FRAMES
        slack = LAG_SLACK * lag + 1
        return alike[max(int(lag - slack), 0) : int(lag + slack) + 2].max(initial=0) if lag >= 4 * ONSET_WIDTH else 0

    def fit(level: float) -> float:
        others = max(alike_after(level * 3 / 2), min(alike_after(level * 2 / 3), alike_after(level * 4 / 3)))
        true = alike_after(level) >= BEAT_OVER_PART * others
        likely = np.exp(-0.5 * (np.log2(level * np.median(pulses) / USUAL_BEAT) / BEAT_OCTAVES) ** 2)
        return true * likely * mean(alike_after(beats * level) for beats in (1, 2, 3, 4))

    return max(PULSE_LEVELS, key=fit)


def local_pulses(struck: np.ndarray, weights: np.ndarray) -> np.ndarray:
    """The seconds between the pulses the chords keep time with, at each chord: a beat, or a few beats or a part of one.

    Around a moment, the chords keep time with a pulse and with its parts: seen as turns of a wheel that goes round
    once a pulse, or once a part of it, they point the same way. The pulses found for the moments are the ones the
    chords keep the best time with that change little from moment to moment (Viterbi). They are found twice, the
    second time near the middle one of the first, or they would drift from a beat to half a beat over a long piece.
    """
    moments = np.arange(struck[0], struck[-1] + LOCAL_HOP, LOCAL_HOP)
    kept = np.empty((len(moments), len(PULSES)))  # how well the chords around each moment keep time with each pulse
    for index, moment in enumerate(moments):
        first, last = np.searchsorted(struck, [moment - 3 * LOCAL_WIDTH, moment + 3 * LOCAL_WIDTH])
        apart = struck[first:last] - moment
        near = weights[first:last] * np.exp(-0.5 * (apart / LOCAL_WIDTH) ** 2)
        turns = np.exp(2j * np.pi * apart[:, None] / PULSES)
        kept[index] = sum(abs(near @ turns**parts) for parts in PULSE_PARTS) / max(near.sum(), 1e-9)
    steps = np.arange(len(PULSES))
    change = LOCAL_INERTIA * (steps[:, None] - steps) ** 2

    def steadiest(kept: np.ndarray) -> np.ndarray:
        best = kept[0]
        origins = []  # for each later moment and each pulse, the pulse before it on the best way there
        for now in kept[1:]:
            ways = best - change
            origins.append(ways.argmax(axis=1))
            best = now + ways.max(axis=1)
        path = [best.argmax()]
        for origin in reversed(origins):
            path.append(origin[path[-1]])
        return PULSES[path[::-1]]

    middle = np.median(steadiest(kept))
    near_middle = (PULSES > middle / LOCAL_BAND) & (PULSES < middle * LOCAL_BAND)
    return np.interp(struck, moments, steadiest(np.where(near_middle, kept, -np.inf)))


def piece_grids(places: np.ndarray, usual: float) -> list[Grids]:
    """The grids a piece can be on, with their costs, from where its chords are on SIMPLE_GRIDS and its `usual` beat in seconds.

    Enough beats in thirds next to another one make every beat a dotted one: a piece with triplets has them a beat
    at a time. Else a piece is either one with triplets or one with notes
    of an eighth of a beat.
    """
    in_three = (places % 4 == 0) & (places % (TATUMS // 2) != 0)
    thirds = np.unique(places[in_three] // TATUMS)
    in_a_row = np.isin(thirds - 1, thirds) | np.isin(thirds + 1, thirds)
    share = COMPOUND_SHARE / (2 if usual >= SLOW_BEAT else 1)
    if in_a_row.sum() > share * len(np.unique(places // TATUMS)):
        return [COMPOUND_GRIDS]
    return [TRIPLET_GRIDS, FINE_GRIDS]


def placed(
    struck: np.ndarray, beats: np.ndarray, costs: np.ndarray, entry: tuple[float, float], timing: float
) -> tuple[float, np.ndarray, np.ndarray]:
    """What the chords cost where they are best placed; each chord's position there, in tatums from the start of the beat
    the first chord is in; and when the score is there.

    `timing` is how far off the line of time a chord is usually struck, in seconds.
    The score runs along a line of time that keeps a tempo. The positions are the cheapest way through the chords
    (Viterbi), where a way costs: a chord being struck off the line; the line's tempo leaving the local one, of `beats`,
    and changing; a chord being off the beat (`costs`, for each chord and slot); and a beat being of a family after
    one of the other (`entry`, for each family). A beat is of one family: divided in two, or in three.
    """
    around = TEMPO_STEP ** np.arange(-TEMPO_STEPS, TEMPO_STEPS + 1)
    turns = np.arange(-TEMPO_TURN, TEMPO_TURN + 1)
    late = np.arange(-MAX_LATE, MAX_LATE + 1)  # how far after the line a chord is struck, in steps of LATE_STEP
    away = np.linspace(-1, 1, len(around))
    pull = (np.where(away < 0, RUSH_PULL, TEMPO_PULL) * away**2)[:, None]
    astray = (late * LATE_STEP) ** 2 / (2 * timing**2)
    enter = np.array(entry)[:, None, None, None]
    total = costs[0][:, None, None] + pull + astray  # of the cheapest way to each slot, tempo and lateness
    # for each later chord: the tatums from the chord before, the family change before that, and the tempo change before that
    steps, changes, turned = [], [], []
    for gap, off_beat, beat in zip(np.diff(struck), costs[1:], (beats[1:] + beats[:-1]) / 2):
        tatum = beat / TATUMS * around
        change = turns**2 / (2 * TEMPO_DRIFT**2 * max(gap / beat, MIN_DRIFT_BEATS))
        ways = np.lib.stride_tricks.sliding_window_view(
            np.pad(total, ((0, 0), (TEMPO_TURN, TEMPO_TURN), (0, 0)), constant_values=np.inf), len(turns), axis=1
        ) + change
        turn = ways.argmin(axis=3)
        eased = np.take_along_axis(ways, turn[..., None], axis=3)[..., 0]
        # from each place of a beat of each family: within the beat, and from the beat before, of either family
        within = np.pad(eased, ((0, 1), (0, 0), (0, 0)), constant_values=np.inf)[SLOT_AT]
        other = within[::-1] + enter
        origins = np.concatenate([within, np.minimum(within, other)]).reshape(-1, *eased.shape[1:])
        # every number of tatums that can leave the chord within reach of the line
        reach = MAX_LATE * LATE_STEP
        step = np.arange(int(max(gap - 2 * reach, 0) / tatum[-1]), ceil((gap + 2 * reach) / tatum[0]) + 1)
        origin = (step[:, None] > SLOT_PLACES) * len(FAMILY_STEPS) * TATUMS + SLOT_FAMILIES * TATUMS + (SLOT_PLACES - step[:, None]) % TATUMS
        # the line moves on by the step at its tempo, the chord by the gap
        later = np.round((gap - step[:, None] * tatum) / LATE_STEP).astype(int)
        before = late - later[..., None] + MAX_LATE
        on_line = (before >= 0) & (before < len(late))
        ways = np.where(
            on_line[:, None],
            origins[origin[:, :, None, None], np.arange(len(around))[:, None], np.clip(before, 0, len(late) - 1)[:, None]],
            np.inf,
        )
        chosen = ways.argmin(axis=0)
        total = np.take_along_axis(ways, chosen[None], axis=0)[0] + off_beat[:, None, None] + gap / beat * pull + astray
        steps.append((step[chosen].astype(np.int32), tatum))
        changes.append(other < within)
        turned.append(turn.astype(np.int8))
    slot, tempo, lateness = np.unravel_index(total.argmin(), total.shape)
    cost = float(total[slot, tempo, lateness])
    back, lates = [], [lateness]
    for gap, (step, tatum), changed, turn in zip(np.diff(struck)[::-1], reversed(steps), reversed(changes), reversed(turned)):
        back.append(step[slot, tempo, lateness])
        lateness -= round((gap - back[-1] * tatum[tempo]) / LATE_STEP)
        family, place = SLOT_FAMILIES[slot], (SLOT_PLACES[slot] - back[-1]) % TATUMS
        if back[-1] > SLOT_PLACES[slot] and changed[family, place, tempo, lateness]:
            family = 1 - family
        slot = SLOT_AT[family, place]
        tempo += turn[slot, tempo, lateness] - TEMPO_TURN
        lates.append(lateness)
    on_time = struck - (np.array(lates[::-1]) - MAX_LATE) * LATE_STEP
    return cost, SLOT_PLACES[slot] + np.concatenate([[0], np.cumsum(back[::-1])]).astype(int), on_time


def lone_thirds(places: np.ndarray) -> np.ndarray:
    """Which chords are in thirds of a beat with no other such chord in their beat or the beats next to it.

    One of those is no triplet: it is a sixteenth played loosely.
    """
    thirds = places % FAMILY_STEPS[0] != 0
    beat = places // TATUMS - places[0] // TATUMS
    near = np.convolve(np.bincount(beat, thirds), np.ones(3), "same")
    return thirds & (near[beat] == 1)


def beat_weights(positions: np.ndarray, ends: np.ndarray, pitches: np.ndarray) -> np.ndarray:
    """How much each beat from the first note's to the last note's sounds like the first of a bar.

    A long note, a low note and a full chord struck on the beat each do, and so does a change of harmony:
    notes in the beat that the beat before did not have, whatever the octave.
    """
    start = positions[0] // TATUMS
    count = positions[-1] // TATUMS - start + 1
    on = positions % TATUMS == 0
    beat = positions[on] // TATUMS - start
    longest, lowest = np.zeros(count), np.full(count, np.inf)
    np.maximum.at(longest, beat, np.minimum((ends[on] - positions[on]) / TATUMS, 4))
    np.minimum.at(lowest, beat, pitches[on])
    usual = np.median(lowest[np.isfinite(lowest)]) if on.any() else 0
    depth = np.clip((usual - lowest) / 12, 0, 2)
    heard = np.zeros((count + 1, 12), dtype=bool)
    heard[positions // TATUMS - start + 1, pitches.astype(int) % 12] = True
    new = (heard[1:] & ~heard[:-1]).sum(axis=1) / np.maximum(heard[1:].sum(axis=1), 1)
    return longest + depth + 0.3 * np.bincount(beat, minlength=count) + NEW_HARMONY * new


def bar_lead(weights: np.ndarray, size: int) -> tuple[float, int]:
    """How far the first beats of bars of `size` beats stand out from the others, and which beat of the first `size` starts a bar."""
    if len(weights) < 2 * size:
        return 0.0, 0
    leads = []
    for phase in range(size):
        first = weights[phase::size]
        leads.append(first.mean() - (weights.sum() - first.sum()) / (len(weights) - len(first)))
    return max(leads), int(np.argmax(leads))


def bar_of(weights: np.ndarray, dotted: bool, fast: bool) -> tuple[int, int, bool]:
    """The beats in a bar, which of the first ones starts a bar, and whether the beats are eighths in threes.

    Plain beats come in fours more often than in twos and `dotted` ones in twos. `fast` beats in threes are eighths,
    and two of them are too short a bar.
    """
    two, three, four, six = (bar_lead(weights, size) for size in (2, 3, 4, 6))
    if three[0] > max(two[0], four[0]):
        if not fast:
            return 3, three[1], False
        return (6, six[1], True) if six[0] >= three[0] else (3, three[1], True)
    return (4, four[1], False) if fast or four[0] > FOUR_LEADS[dotted] * two[0] else (2, two[1], False)


def next_onsets(positions: np.ndarray) -> np.ndarray:
    """Where the next note of a staff is struck after each of its notes, or infinity after the last."""
    onsets = np.unique(positions)
    return np.append(onsets, np.inf)[np.searchsorted(onsets, positions, "right")]


def written_ends(positions: np.ndarray, ends: np.ndarray, step: int, triplets: bool, tempo: np.ndarray) -> np.ndarray:
    """Where each note of a staff is written as ending, in tatums; `ends` are where they were let go.

    A note let go late enough on the way to the next one, or a moment after it, reaches it. Any other end is on the
    grid of `step` tatums, and one a moment after two steps or a beat is on that. `tempo` is the tatums a second
    around each note. With `triplets`, a note in thirds of a beat stays inside its beat, so no tuplet crosses a beat.
    """
    # the notes of a chord are let go a little apart, and still end together
    order = np.lexsort((ends, positions))
    apart = (np.diff(positions[order], prepend=-1) > 0) | (np.diff(ends[order], prepend=0) > step / 2)
    together = np.empty(len(order), dtype=int)
    together[order] = np.cumsum(apart) - 1
    ends = (np.bincount(together, ends) / np.bincount(together))[together]
    following = next_onsets(positions)
    legato = (ends >= positions + LEGATO * (following - positions)) & (ends <= following + np.maximum(step, LEGATO_LATE * tempo))
    # a note off the grid of `step` is on a finer one, and is at least one step of that long
    finer = np.where(positions % step == 0, step, np.where(positions % 3 == 0, np.maximum(np.gcd(positions, step), 3), 4))
    strong = np.maximum(ends // (2 * step) * (2 * step), ends // TATUMS * TATUMS)
    snapped = np.where(ends - strong <= SNAP_BACK * tempo, strong, ends)
    on_step = np.maximum(np.round(snapped / step) * step, positions + finer)
    written = np.where(legato, following, on_step)
    if triplets:
        beat_end = (positions // TATUMS + 1) * TATUMS
        in_thirds = positions % 3 != 0
        thirds = np.clip(np.round(written / 4) * 4, positions + 4, beat_end)
        # a note on the beat can still end where a triplet note starts in its beat
        odd_end = ~in_thirds & (written % 3 != 0) & ~((positions % TATUMS == 0) & (written < beat_end))
        written = np.where(in_thirds, thirds, np.where(odd_end, on_step, written))
    return written.astype(int)


def filled(positions: np.ndarray, written: np.ndarray, eighth: int, triplets: bool) -> np.ndarray:
    """Where the notes of a staff end for no short rest to follow a short note; `written` is where they ended.

    A note before a silence lasts to the next point of `eighth` tatums or the next beat, whichever is first, and no
    further than the next note. With `triplets`, a note in thirds of a beat, or one that ends or would end on one, ends
    where it did: the rest after it is then a value of the triplet too.
    """
    following = next_onsets(positions)
    point = np.minimum(np.ceil(written / eighth) * eighth, np.ceil(written / TATUMS) * TATUMS)
    target = np.minimum(point, following)
    plain = (positions % 3 == 0) & (written % 3 == 0) & (target % 3 == 0) if triplets else True
    return np.where((written < following) & plain, target, written).astype(int)


def fits(start: int, end: int, triplets: bool) -> bool:
    """Whether a note from `start` to `end` tatums can be written without leaving a value no triplet has."""
    if not triplets or start % 3 == 0 and end % 3 == 0:
        return True
    return start % 4 == 0 and end % 4 == 0 and end <= (start // TATUMS + 1) * TATUMS


def engraved(
    starts: np.ndarray, stops: np.ndarray, let_go: np.ndarray, origin: int, bar: int, triplets: bool
) -> np.ndarray:
    """Where the notes of a staff stop as a printed part writes them, in tatums; `stops` are where they stop now.

    Notes struck together stop together, at the next note of the staff, unless one is held a beat or more past it: that
    one stays a line of its own. A rest is left only for a silence of a beat or more. A note is tied over a bar line
    only when it is struck in the beat before it and let go after it, as a printed part ties an anticipation and leaves
    a note held longer to the pedal. `let_go` is where each note was let go; bars are `bar` tatums from `origin`. The
    notes of a run, off the tatums, are left.
    """
    def bar_line(start: int) -> int:
        """The first bar line after `start`."""
        return origin + ((start - origin) // bar + 1) * bar

    whole = [all(isinstance(value, (int, np.integer)) for value in pair) for pair in zip(starts, stops)]
    stops = stops.copy()
    struck = defaultdict(list)
    for index, start in enumerate(starts):
        struck[start].append(index)
    onsets = sorted(struck)
    for start, following in zip(onsets, onsets[1:]):
        notes = np.array(struck[start])
        if not isinstance(following, (int, np.integer)) or not all(whole[note] for note in notes):
            continue
        chord = notes[stops[notes] < following + HELD_OVER * TATUMS]
        if not len(chord):
            continue
        ends = int(max(stops[chord]))
        end = ends if following - ends >= SILENCE * TATUMS else following
        if end > bar_line(start) and max(let_go[chord]) < bar_line(start) + TIE_SLACK * TATUMS:
            end = bar_line(start)
        if not fits(start, end, triplets):
            end = ends if fits(start, ends, triplets) else None
        if end is not None:
            stops[chord] = end
    for note, start in enumerate(starts):
        if whole[note] and stops[note] > bar_line(start) and bar_line(start) - start > TATUMS:
            stops[note] = bar_line(start)
    return stops


def two_lines(starts: np.ndarray, stops: np.ndarray) -> np.ndarray:
    """Where the notes of a staff stop for no more than two of its chords to sound at a time.

    One line is of the notes held over later ones, and the other of the notes that move. A note struck while one is
    held stops at the next one at the latest, and the notes struck together stop at two places at the most.
    """
    def bar_line(start: int) -> int:
        """The first bar line after `start`."""
        return origin + ((start - origin) // bar + 1) * bar

    whole = [all(isinstance(value, (int, np.integer)) for value in pair) for pair in zip(starts, stops)]
    stops = stops.copy()
    struck = defaultdict(list)
    for note, start in enumerate(starts):
        struck[start].append(note)
    held = -np.inf  # where the line of held notes is free from
    for start, following in zip(sorted(struck), [*sorted(struck)[1:], None]):
        notes = np.array(struck[start])
        longest = max(stops[notes])
        if held > start:
            stops[notes] = longest if following is None else min(longest, following)
            continue
        over = stops[notes] > following if following is not None else np.zeros(len(notes), dtype=bool)
        hold = over if over.any() else stops[notes] == longest
        stops[notes[hold]] = held = longest
        if not hold.all():
            stops[notes[~hold]] = max(stops[notes[~hold]])
    return stops


def key_fits(notes: list[Note]) -> dict[int, tuple[float, key.Key]]:
    """For each signature, as its sharps out of twelve: how well its key that fits the notes best does, and that key.

    D flat major is music21's C sharp major, which is written here with the fewer signs.
    """
    best = estimated_key(notes)
    fits = {}
    for candidate in [best, *best.alternateInterpretations]:
        fit = candidate.correlationCoefficient
        if abs(candidate.sharps) > 6:
            candidate = key.Key(candidate.tonic.getEnharmonic().name, candidate.mode)
        fits[candidate.sharps % 12] = max(fits.get(candidate.sharps % 12, (fit, candidate)), (fit, candidate), key=lambda way: way[0])
    return fits


def piece_key(notes: list[Note]) -> key.Key:
    """The key that fits all the notes best: a sheet opens in it, and the player names its song by it."""
    _, best = max(key_fits(notes).values(), key=lambda way: way[0])
    return best


def local_keys(notes: list[Note], sign: meter.TimeSignature) -> list[tuple[Fraction, key.Key]]:
    """The keys of notes in bars of one time signature, each with the bar line it starts at.

    The key of all the notes holds until another signature fits the `KEY_BARS` bars from a bar line on far better, and
    has more of their notes in its scale: a tune in a mode fits the key of another signature, and has none of its signs.
    Those bars can still have some of the old key in them. The new key is then the one that fits best the bars from
    any of them on, and it starts at the first of them whose own notes it fits better than the old one, and those of
    that bar and the next too: a bar of a note or two fits any key.
    """
    bar = Fraction(sign.barDuration.quarterLength)
    notes = sorted(notes)
    starts = [offset for offset, _, _ in notes]

    def window(first: int, bars: int) -> list[Note]:
        return notes[bisect_left(starts, first * bar) : bisect_left(starts, (first + bars) * bar)]

    @cache
    def fits(first: int, bars: int) -> dict[int, tuple[float, key.Key]]:
        return key_fits(window(first, bars) or notes)

    def in_scale(first: int, signature: key.Key) -> int:
        scale = {degree.pitchClass for degree in signature.pitches}
        return sum(midi % 12 in scale for _, _, midi in window(first, KEY_BARS))

    current = piece_key(notes)
    keys = {Fraction(0): current}
    windows = starts[-1] // bar + 1 - KEY_BARS + 1
    first = 0
    while first < windows:
        here = fits(first, KEY_BARS)
        ahead = range(first, min(first + KEY_BARS, windows))
        first += 1
        if max(fit for fit, _ in here.values()) - here[current.sharps % 12][0] < KEY_MARGIN:
            continue
        _, new = max((way for start in ahead for way in fits(start, KEY_BARS).values()), key=lambda way: way[0])
        old, sharps = current.sharps % 12, new.sharps % 12
        if sharps == old or in_scale(ahead[0], new) <= in_scale(ahead[0], current):
            continue
        start = next((b for b in ahead if all(fits(b, bars)[sharps][0] > fits(b, bars)[old][0] for bars in (1, 2))), ahead[0])
        keys[start * bar] = current = new
        first = start + KEY_BARS
    return key_changes(keys, [(Fraction(0), sign)])


def off_line(at: np.ndarray, struck: np.ndarray) -> tuple[float, np.ndarray]:
    """How far off the straight line through them chords struck at `struck` and written `at` are, and the line."""
    line = np.polyfit(at, struck, 1)
    return float(np.sqrt(np.mean((np.polyval(line, at) - struck) ** 2))), line


def runs(
    struck: np.ndarray, places: np.ndarray, line_places: np.ndarray, line_times: np.ndarray
) -> list[tuple[range, Fraction, Fraction]]:
    """The runs of even notes that no grid has, among the chords of a staff struck at `struck` and placed at `places`:
    for each, which chords, the place of the first in tatums, and the tatums from each to the next.

    A run takes whole beats and divides them in a number of fast parts no grid does, more than two to a beat. Each part
    has its chord, but for the first, which can be a rest. The chords are struck evenly, far more so than their
    places on the grids are even, and their parts start and end where the beats do.
    """
    found = []
    free = int(line_places[1]) // TATUMS * TATUMS
    for start in range(free, int(line_places[-2]), TATUMS):
        for beats, parts in product(RUN_BEATS, RUN_PARTS):
            span = beats * TATUMS
            ends = np.interp([start, start + span], line_places, line_times)
            part = (ends[1] - ends[0]) / parts
            if start < free or parts <= 2 * beats or not FASTEST <= part <= RUN_SLOWEST:
                continue
            first, last = np.searchsorted(struck, ends - part / 2)
            rest = parts - int(last - first)
            if rest not in (0, 1) or len(set(places[first:last])) == 1:
                continue
            off, line = off_line(np.arange(rest, parts), struck[first:last])
            off_grid, _ = off_line(places[first:last], struck[first:last])
            if off <= min(RUN_EVEN * part, RUN_OVER_GRID * off_grid) and abs(np.polyval(line, [0, parts]) - ends).max() <= RUN_ENDS * part:
                found.append((range(first, last), start + Fraction(rest * span, parts), Fraction(span, parts)))
                free = start + span
    return found


def player_score(notes_file: dict, transpose: int = 0) -> tuple[stream.Score, list[list[float]]]:
    """A performance in seconds as a piano score, and the anchors [quarter, seconds] of its beats from the first bar line on."""
    onsets, ends, pitches, velocities = played_notes(notes_file, transpose).T
    chord_of, struck, weights, depths = chords(onsets, ends, pitches, velocities)
    if len(struck) > MAX_CHORDS:
        raise BadInput("the performance is too long for a sheet")
    pulses = local_pulses(struck, weights)
    beats = pulses * beats_per_pulse(struck, weights, pulses)

    def place(grids: Grids, timing: float) -> tuple[float, np.ndarray, np.ndarray]:
        entry = (AWAY_BEAT, 0.0) if grids is COMPOUND_GRIDS else (0.0, AWAY_BEAT)
        return placed(struck, beats, off_beat_costs(weights, depths, beats, grids), entry, timing)

    # placed first to find what the piece is like: how full of fast notes, how exactly played, and on which grids
    _, places, on_time = place(SIMPLE_GRIDS, TIMINGS[1])
    # a piece this full of fast notes is easier followed with half the beat for a beat; the written beat is then two of them
    per = 2 if np.mean(places % (TATUMS // 4) == TATUMS // 8) > FINE_SHARE else 1
    if per == 2:
        beats = beats / 2
        _, places, on_time = place(SIMPLE_GRIDS, TIMINGS[1])
    usual = float(np.median(beats))
    # the line bends towards the chords, which leaves them less late than they are struck
    timing = float(np.clip(LINE_BEND * np.sqrt(np.mean((struck - on_time) ** 2)), *TIMINGS))
    # and then for good, on whichever of its grids cost the least
    (_, places, on_time), grids = min(((place(grids, timing), grids) for grids in piece_grids(places, usual)), key=lambda way: way[0][0])
    dotted = grids is COMPOUND_GRIDS
    if not dotted:
        sixteenth = TATUMS // 4
        moved = np.where(lone_thirds(places), np.round(places / sixteenth).astype(int) * sixteenth, places)
        on_time = on_time + (moved - places) * beats / TATUMS
        places = moved

    # the line of time, carried on at the first and the last tempo for bars and notes to end on
    spare = TATUMS * (MAX_BAR + ceil((ends.max() - struck[-1]) / beats[-1]))
    line_places, at = np.unique(np.concatenate([[places[0] - spare], places, [places[-1] + spare]]), return_inverse=True)
    line_times = np.concatenate([[on_time[0] - spare * beats[0] / TATUMS], on_time, [on_time[-1] + spare * beats[-1] / TATUMS]])
    line_times = np.bincount(at, line_times) / np.bincount(at)

    positions = places[chord_of]
    let_go = np.interp(ends, line_times, line_places)
    staves = [pitches >= MIDDLE_C, pitches < MIDDLE_C]
    tempo = TATUMS / beats[chord_of]

    def ends_on(step: int) -> np.ndarray:
        written = np.empty(len(positions), dtype=int)
        for staff_notes in staves:
            written[staff_notes] = written_ends(positions[staff_notes], let_go[staff_notes], step, not dotted, tempo[staff_notes])
        return written

    # the bars are found with the ends on parts of a beat, as how long a beat is in quarters comes with them
    part = 4 if dotted else 6
    written = ends_on(part)
    size, phase, eighths = bar_of(beat_weights(positions, written, pitches), dotted, not dotted and usual < FAST_BEAT)
    beat_quarters = (Fraction(3, 2) if dotted else Fraction(1, 2) if eighths else Fraction(1)) / per
    # a shorter end than a sixteenth note is hard to read, however short the beat
    eighth_note = int(TATUMS / 2 / beat_quarters)
    if eighth_note // 2 > part:
        written = ends_on(eighth_note // 2)
    for staff_notes in staves:
        written[staff_notes] = filled(positions[staff_notes], written[staff_notes], eighth_note, not dotted)
    count, unit = (3 * size, 8 * per) if dotted else (size, 8 * per) if eighths else (size, 4 * per)
    if not (dotted or eighths) and size > per and size % per == 0:
        # four halves of a beat are two beats
        count, unit = count // per, unit // per
    sign = meter.TimeSignature(f"{count}/{unit}")
    # the bar the first note is in starts on a beat of its own
    origin = TATUMS * (int(positions[0]) // TATUMS + phase - (size if phase else 0))
    # the notes of a run are written where the run has them, each as long as a part of it
    starts, stops = positions.astype(object), written.astype(object)
    for staff_notes in staves:
        staff_chords = np.unique(chord_of[staff_notes])
        for members, first, part in runs(struck[staff_chords], places[staff_chords], line_places, line_times):
            start, end = (floor(first) // TATUMS * TATUMS, first + len(members) * part)
            # a run over a bar line would be cut there, into pieces of parts that have no value; and one that starts
            # inside a span of its own length is beamed with the notes around it, which Verovio then plays as its parts
            if (start - origin) // (size * TATUMS) != (end - 1 - origin) // (size * TATUMS) or (start - origin) % (end - start):
                continue
            for index, member in enumerate(staff_chords[members]):
                in_run = staff_notes & (chord_of == member)
                starts[in_run] = first + index * part
                stops[in_run] = first + (index + 1) * part
            # and a note from before the run that ends among its parts would leave a rest that has none
            into = staff_notes & (starts < start) & (stops > start) & (stops < end)
            stops[into] = start
    for staff_notes in staves:
        stops[staff_notes] = engraved(starts[staff_notes], stops[staff_notes], let_go[staff_notes], origin, size * TATUMS, not dotted)
        stops[staff_notes] = two_lines(starts[staff_notes], stops[staff_notes])

    def quarters(tatums: int | Fraction) -> Fraction:
        return Fraction(tatums) / TATUMS * beat_quarters

    notes = [
        [
            (quarters(position - origin), quarters(end - position), int(midi))
            for position, end, midi in zip(starts[staff_notes], stops[staff_notes], pitches[staff_notes])
        ]
        for staff_notes in staves
    ]
    times = np.interp(np.arange(origin, places[-1] + 3 * TATUMS, TATUMS), line_places, line_times)
    # a note can be struck a moment ahead of the bar line it is written on
    times[0] = min(times[0], onsets[0])
    # rounded down, so the first anchor stays at or before the first note
    seconds = np.floor(times * ANCHORS_PER_SECOND) / ANCHORS_PER_SECOND
    beat_starts = np.arange(len(times)) * float(beat_quarters)
    # up to the first beat at or after the last note and one more, as the page holds whatever is later at the last anchor
    anchors = [[float(start), float(at)] for start, at in zip(beat_starts, seconds)][: np.searchsorted(seconds, onsets[-1]) + 2]
    if seconds[0] < 0:
        # the first bar starts before the recording does: the anchors start where the recording does
        anchors = [[round(float(np.interp(0, times, beat_starts)), 6), 0.0], *(anchor for anchor in anchors if anchor[1] > 0)]
    return piano_score(*notes, local_keys(notes[0] + notes[1], sign), [(Fraction(0), sign)]), anchors


def make_score(args: argparse.Namespace) -> None:
    # a Music21Exception is left to fail as ours (1): the notes are of our own transcription, not a file of the user's
    score, anchors = player_score(json.loads(args.notes.read_text()), args.transpose)
    write_score(score, args.out_dir / "score.musicxml", args.title)
    (args.out_dir / "timemap.json").write_text(json.dumps(anchors))
    print("PROGRESS 1", flush=True)


def song_key(args: argparse.Namespace) -> None:
    """Prints the key of a performance as a song's key: {"tonic": its pitch class, "mode": "major" or "minor"}.

    Seconds stand in for quarters, as only how long each pitch sounds next to the others counts. A performance with no
    notes is in C major.
    """
    notes = [(n["t"], n["d"], n["p"]) for n in json.loads(args.notes.read_text())["notes"]]
    found = piece_key(notes) if notes else key.Key("C")
    print(json.dumps({"tonic": found.tonic.pitchClass, "mode": found.mode}), flush=True)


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
    song = commands.add_parser("key")
    song.add_argument("notes", type=Path)
    song.set_defaults(run=song_key)
    midi =commands.add_parser("midi")
    midi.add_argument("midi", type=Path)
    midi.add_argument("out", type=Path)
    midi.set_defaults(run=midi_score)
    mxl = commands.add_parser("mxl")
    mxl.add_argument("mxl", type=Path)
    mxl.add_argument("out", type=Path)
    mxl.set_defaults(run=mxl_score)
    args = parser.parse_args()

    # exit through the handlers below when the server cancels the job, so the temp directory is removed
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
    try:
        args.run(args)
    except BadInput as err:
        print(err, file=sys.stderr)
        sys.exit(BAD_INPUT_EXIT)


if __name__ == "__main__":
    main()
