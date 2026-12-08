"""Tests for player_score: a transcribed performance in seconds in, a two-staff piano score and its time map out."""
import random
import re
import tempfile
import unittest
import xml.etree.ElementTree as ET
from collections import defaultdict
from collections.abc import Callable
from fractions import Fraction
from pathlib import Path
from unittest import mock

import numpy as np
from music21 import clef, key, meter, note, stream

import make_score
from make_score import BadInput, player_score, write_score

LEAD_IN = 0.5  # seconds of silence before the first note
ARTICULATION = 0.9  # share of its written length a note sounds
MIDDLE_C = 60
BARS = 8
BEATS = 4 * BARS
GRID_STEPS_PER_BEAT = 128
MELODY = [72, 74, 76, 77, 79, 81, 76, 74]
BASS = [36, 43, 41, 38]
ROLLED_CHORD = [61, 64, 68, 70]
ROLL_STEP = 0.008  # seconds between the notes of a rolled chord
ROUND_TRIP_TOLERANCE = 0.05  # seconds
OVERLAP = 0.06  # seconds a legato note is held into the next, or a note is let go after its beat
DETACHED = 0.08  # seconds a short detached chord sounds
BEAT_SECONDS = 0.6  # a quarter note at the default 100 bpm
SIXTEENTH = 0.25  # quarters
EIGHTH = 0.5  # quarters
ARPEGGIO = [43, 47, 50, 47]  # in the bass staff, over the held bass note
MAX_VOICES = 2  # what a staff is written in at most
MAJOR_SCALE = [0, 2, 4, 5, 7, 9, 11]  # semitones above the tonic
# semitones above the tonic of the bass note of each bar: I V iii V. The tonic is not most of the piece, and the
# bass has no fourth, which the key estimate would take for a key a fifth below
PROGRESSION = [0, 7, 4, 7]
BARS_PER_KEY = 16  # bars a piece stays in a key
KEY_CHANGE_SLACK = 4  # quarters the written key change may be off the bar where the new key starts
D_FLAT_SHARPS = -5
# the notes of a tuplet to the notes they take the time of: triplets, and the runs Verovio is seen to play as written
TUPLETS = {(3, 2), (5, 4), (7, 4), (11, 8), (13, 8)}
# (offset in beats, length in beats) of each bar of the melody, in turn
RHYTHMS = [
    [(0, 1), (1, 0.5), (1.5, 0.5), (2, 1), (3, 0.5), (3.5, 0.5)],
    [(0, 0.5), (0.5, 0.5), (1, 1), (2, 0.5), (2.5, 0.5), (3, 1)],
    [(0, 1), (1, 1), (2, 0.5), (2.5, 0.5), (3, 1)],
    [(0, 0.5), (0.5, 0.5), (1, 0.5), (1.5, 0.5), (2, 1), (3, 1)],
]
Event = tuple[float, float, int, float]  # offset and length in beats, MIDI pitch, velocity
Tempo = Callable[[float], float]  # beats per minute at a beat


def steady(bpm: float) -> Tempo:
    return lambda beat: bpm


def accelerating(beat: float) -> float:
    return 90 + 25 * beat / BEATS


def ritardando(beat: float) -> float:
    """100 bpm, slowing to 70 over the last bar."""
    return 100 - 30 * max(0, beat - (BEATS - 4)) / 4


def performance(events: list[Event], tempo: Tempo = steady(100), jitter: float = 0.0, seed: int = 1) -> dict:
    """The notes.json of `events` played at `tempo`, each onset off by up to `jitter` seconds."""
    end = max(beat + length for beat, length, *_ in events)
    beats = np.arange(0, end + 2, 1 / GRID_STEPS_PER_BEAT)
    spans = [60 / tempo(beat) / GRID_STEPS_PER_BEAT for beat in beats[:-1]]
    elapsed = np.concatenate([[0], np.cumsum(spans)])

    def seconds(beat: float) -> float:
        return float(np.interp(beat, beats, elapsed))

    rng = random.Random(seed)
    notes = [
        {
            "t": LEAD_IN + seconds(beat) + rng.uniform(-jitter, jitter),
            "d": (seconds(beat + length) - seconds(beat)) * ARTICULATION,
            "p": pitch,
            "v": velocity,
        }
        for beat, length, pitch, velocity in events
    ]
    notes.sort(key=lambda note: note["t"])
    return {"version": 1, "duration": max(n["t"] + n["d"] for n in notes), "notes": notes, "pedals": []}


def held_past_ends(events: list[Event], overshoot_of: Callable[[Event], float]) -> dict:
    """The notes.json of `events` at 100 bpm, each held its full length and `overshoot_of(event)` seconds more."""
    notes = [
        {
            "t": LEAD_IN + event[0] * BEAT_SECONDS,
            "d": event[1] * BEAT_SECONDS + overshoot_of(event),
            "p": event[2],
            "v": event[3],
        }
        for event in events
    ]
    notes.sort(key=lambda n: n["t"])
    return {"version": 1, "duration": max(n["t"] + n["d"] for n in notes), "notes": notes, "pedals": []}


def four_four_events(bars: int = BARS) -> list[Event]:
    """A bass note on every downbeat under a melody of quarters and eighths."""
    events = []
    step = 0
    for bar in range(bars):
        events.append((4 * bar, 4, BASS[bar % len(BASS)], 0.9))
        for offset, length in RHYTHMS[bar % len(RHYTHMS)]:
            events.append((4 * bar + offset, length, MELODY[step % len(MELODY)], 0.6))
            step += 1
    return events


def eighth_note_events() -> list[Event]:
    events = [(4 * bar, 4, BASS[bar % len(BASS)], 0.9) for bar in range(BARS)]
    events += [(k / 2, 0.5, MELODY[k % len(MELODY)], 0.6) for k in range(2 * BEATS)]
    return events


def detached_chord_events() -> list[Event]:
    """A bass note on every beat, under a chord on every eighth."""
    events = [(beat, 1, BASS[(beat // 4) % len(BASS)], 0.9) for beat in range(BEATS)]
    for k in range(2 * BEATS):
        root = MELODY[k % len(MELODY)]
        events += [(k / 2, 0.5, pitch, 0.6) for pitch in (root, root + 4, root + 7)]
    return events


def arpeggio_events() -> list[Event]:
    """A bass note held for each bar, under eighth notes that move in the same staff."""
    events = [(4 * bar, 4, 36, 0.9) for bar in range(BARS)]
    events += [(k / 2, 0.5, ARPEGGIO[k % len(ARPEGGIO)], 0.6) for k in range(2 * BEATS)]
    return events


def key_events(tonic: int, first_bar: int, bars: int, chromatic_bar: int | None = None) -> list[Event]:
    """A bass note held for each bar of `bars` bars from `first_bar`, going round the chords of the key of pitch class
    `tonic`, under a melody that walks through its whole scale, or runs up in semitones in `chromatic_bar`."""
    events = []
    for bar in range(first_bar, first_bar + bars):
        events.append((4 * bar, 4, 36 + tonic + PROGRESSION[bar % len(PROGRESSION)], 0.9))
        if bar == chromatic_bar:
            events += [(4 * bar + k / 2, 0.5, 72 + tonic + k, 0.6) for k in range(8)]
        else:
            events += [(4 * bar + k, 1, 72 + tonic + MAJOR_SCALE[(3 * bar + k) % 7], 0.6) for k in range(4)]
    return events


def triplet_events() -> list[Event]:
    """Eighth-note triplets on the first and third beat of each bar, quarters on the others."""
    events = []
    step = 0
    for bar in range(BARS):
        start = 4 * bar
        events.append((start, 4, BASS[bar % len(BASS)], 0.9))
        for beat in (0, 2):
            for third in range(3):
                events.append((start + beat + third / 3, 1 / 3, MELODY[step % len(MELODY)], 0.6))
                step += 1
        for beat in (1, 3):
            events.append((start + beat, 1, MELODY[step % len(MELODY)], 0.6))
            step += 1
    return events


def gapped_triplet_events() -> list[Event]:
    """Every other bar starts with a triplet and then one with a rest for its middle note; all else is quarters."""
    events = []
    for bar in range(BARS):
        start = 4 * bar
        events.append((start, 4, BASS[bar % len(BASS)], 0.9))
        thirds = [] if bar % 2 else [third / 3 for third in (0, 1, 2, 3, 5)]
        events += [(start + offset, 1 / 3, MELODY[index], 0.6) for index, offset in enumerate(thirds)]
        events += [(start + beat, 1, MELODY[beat], 0.6) for beat in range(len(thirds) // 2, 4)]
    return events


def mixed_events() -> list[Event]:
    """Beats of triplets and beats of sixteenths side by side, with a staccato note at the head of a triplet and an
    inner note held from a sixteenth into a triplet."""
    events = []
    step = 0
    for bar in range(BARS):
        start = 4 * bar
        events.append((start, 4, BASS[bar % len(BASS)], 0.9))
        events.append((start + 1.5, 1.2, 62, 0.5))
        melody = [(third / 3, 1 / 3) for third in range(3)]
        melody += [(1 + quarter / 4, 1 / 4) for quarter in range(4)]
        melody += [(2, 0.15), (2 + 1 / 3, 1 / 3), (2 + 2 / 3, 1 / 3), (3, 0.25), (3.5, 0.5)]
        for offset, length in melody:
            events.append((start + offset, length, MELODY[step % len(MELODY)], 0.6))
            step += 1
    return events


def waltz_events() -> list[Event]:
    """A bass note on the downbeat, and a chord on each of the other two beats."""
    events = []
    for bar in range(BARS):
        start = 3 * bar
        events.append((start, 3, BASS[bar % len(BASS)], 0.9))
        for beat in (1, 2):
            events += [(start + beat, 1, pitch, 0.5) for pitch in (64, 67, MELODY[bar % len(MELODY)])]
    return events


def compound_events() -> list[Event]:
    """Six eighths a bar, as the quarter-note beats of 6/8 are dotted: beats are counted in quarters, so a bar is 3 long."""
    rhythms = [[(0, 1.5), (1.5, 0.5), (2, 0.5), (2.5, 0.5)], [(0, 0.5), (0.5, 0.5), (1, 0.5), (1.5, 1.5)]]
    events = []
    step = 0
    for bar in range(BARS):
        events.append((3 * bar, 3, BASS[bar % len(BASS)], 0.9))
        for offset, length in rhythms[bar % len(rhythms)]:
            events.append((3 * bar + offset, length, MELODY[step % len(MELODY)], 0.6))
            step += 1
    return events


def rolled(notes_file: dict, pitches: list[int]) -> dict:
    """The performance with the notes of `pitches` struck one after another, ROLL_STEP apart."""
    for note in notes_file["notes"]:
        if note["p"] in pitches:
            note["t"] += ROLL_STEP * pitches.index(note["p"])
    return notes_file


def sounding(score: stream.Score) -> list[tuple[float, int, int]]:
    """(offset in quarters, MIDI pitch, index of the staff) of each note, a chord's notes apart and a tied note once."""
    result = []
    for index, part in enumerate(score.parts):
        flat = part.flatten().stripTies()
        for note in flat.notes:
            result += [(float(flat.elementOffset(note)), pitch.midi, index) for pitch in note.pitches]
    return result


def positions(score: stream.Score) -> set[tuple[float, int]]:
    """(quarters after the first note, pitch) of every note."""
    notes = sounding(score)
    first = min(offset for offset, *_ in notes)
    return {(round(offset - first, 3), pitch) for offset, pitch, _ in notes}


def expected_positions(events: list[Event], transpose: int = 0) -> set[tuple[float, int]]:
    first = min(beat for beat, *_ in events)
    return {(round(beat - first, 3), pitch + transpose) for beat, _, pitch, _ in events}


def odd_values(score: stream.Score) -> list[tuple[float, float]]:
    """(offset, length) in quarters of each note and rest that is neither a plain value nor a value of a triplet."""
    return [
        (float(item.getOffsetInHierarchy(score)), float(item.quarterLength))
        for item in score.recurse().notesAndRests
        if item.duration.type in ("complex", "inexpressible")
        or [(tuplet.numberNotesActual, tuplet.numberNotesNormal) for tuplet in item.duration.tuplets] not in ([], [(3, 2)])
    ]


def tuplet_marks(score: stream.Score) -> list[str]:
    """The notes and rests of each voice, bar after bar: `<` a tuplet that starts a group, `-` one inside, `>` one that
    stops it, `o` one alone, `.` no tuplet."""
    signs = {"start": "<", None: "-", "stop": ">", "startStop": "o"}
    voices = [voice for bar in score[stream.Measure] for voice in (list(bar.voices) or [bar])]
    return ["".join(signs[item.duration.tuplets[0].type] if item.duration.tuplets else "." for item in voice.notesAndRests) for voice in voices]


def badly_marked(score: stream.Score) -> list[str]:
    """The voices that have a tuplet outside a start and its stop."""
    return [voice for voice in tuplet_marks(score) if not re.fullmatch(r"([.o]|<-*>)*", voice)]


def from_zero(notes_file: dict) -> dict:
    """The performance with its first note at the very start of the recording."""
    first = min(note["t"] for note in notes_file["notes"])
    for note in notes_file["notes"]:
        note["t"] -= first
    return notes_file


def written(score: stream.Score) -> ET.Element:
    """The MusicXML the page gets. The writer changes the score, which is of no use after."""
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "score.musicxml"
        write_score(score, out, "")
        return ET.parse(out).getroot()


def voice_lengths(root: ET.Element) -> list[tuple[str, str, Fraction, Fraction]]:
    """(measure number, voice, quarters its notes and rests take, quarters of the bar) of every voice of every measure."""
    result = []
    for measure in root.find("part").findall("measure"):
        divisions = int(measure.findtext("attributes/divisions", 0)) or divisions
        if measure.find("attributes/time") is not None:
            bar = Fraction(4 * int(measure.findtext("attributes/time/beats")), int(measure.findtext("attributes/time/beat-type")))
        lengths = defaultdict(Fraction)
        for note in measure.findall("note"):
            if note.find("chord") is None and note.find("grace") is None:
                lengths[note.findtext("voice")] += Fraction(int(note.findtext("duration")), divisions)
        result += [(measure.get("number"), voice, length, bar) for voice, length in lengths.items()]
    return result


def time_signature(score: stream.Score) -> str:
    return score.parts[0].flatten().getElementsByClass(meter.TimeSignature).first().ratioString


def visible_voices(bar: stream.Measure) -> int:
    """How many voices of the bar have a note in them, a bar with no voices being one."""
    voices = list(bar.voices)
    if not voices:
        return 1
    return sum(1 for voice in voices if any(not isinstance(item, note.Rest) for item in voice.notesAndRests))


def between_first_and_last_note(part: stream.Part) -> list[note.GeneralNote]:
    """The notes and rests of the staff from its first note to its last, leaving out the bar padding before and after."""
    flat = part.flatten()
    offsets = [float(flat.elementOffset(item)) for item in flat.notes]
    return [item for item in flat.notesAndRests if min(offsets) <= float(flat.elementOffset(item)) <= max(offsets)]


def key_signatures(score: stream.Score) -> list[tuple[float, int]]:
    """(offset in quarters, sharps) of each key signature of the treble staff; flats are negative."""
    flat = score.parts[0].flatten()
    return [(float(flat.elementOffset(item)), item.sharps) for item in flat.getElementsByClass(key.KeySignature)]


class PlayerScoreCase(unittest.TestCase):
    def assert_exact_positions(self, events: list[Event], **played) -> stream.Score:
        score, _ = player_score(performance(events, **played))
        self.assertEqual(positions(score), expected_positions(events))
        return score


class PositionTest(PlayerScoreCase):
    def test_puts_every_note_of_a_steady_four_four_performance_at_its_position(self):
        score = self.assert_exact_positions(four_four_events())
        self.assertEqual(time_signature(score), "4/4")

    def test_puts_every_note_at_its_position_despite_onset_jitter(self):
        self.assert_exact_positions(four_four_events(), jitter=0.01)

    def test_follows_a_tempo_that_gradually_speeds_up(self):
        self.assert_exact_positions(four_four_events(), tempo=accelerating, jitter=0.005)

    def test_follows_a_ritardando_over_the_last_bar(self):
        self.assert_exact_positions(four_four_events(), tempo=ritardando)

    def test_puts_eighth_note_triplets_at_thirds_of_a_beat(self):
        self.assert_exact_positions(triplet_events(), tempo=steady(80), jitter=0.005)

    def test_puts_the_eighths_of_six_eight_at_half_quarters_and_the_bass_on_the_downbeats(self):
        events = compound_events()
        score = self.assert_exact_positions(events, tempo=steady(90))
        self.assertEqual(time_signature(score), "6/8")
        self.assert_on_downbeats(score, bar=3)

    def test_writes_a_waltz_in_three_four_with_the_bass_on_the_downbeats(self):
        events = waltz_events()
        score = self.assert_exact_positions(events, tempo=steady(120), jitter=0.005)
        self.assertEqual(time_signature(score), "3/4")
        self.assert_on_downbeats(score, bar=3)

    def test_puts_the_notes_of_a_rolled_chord_at_one_position(self):
        events = [event for event in four_four_events() if event[0] != 14]
        events += [(14, 1, pitch, 0.6) for pitch in ROLLED_CHORD]
        score, _ = player_score(rolled(performance(events), ROLLED_CHORD))
        found = [offset for offset, pitch, _ in sounding(score) if pitch in ROLLED_CHORD]
        self.assertEqual(len(found), len(ROLLED_CHORD))
        self.assertEqual(len({round(offset, 3) for offset in found}), 1)

    def assert_on_downbeats(self, score: stream.Score, bar: float) -> None:
        offsets = [offset for offset, pitch, _ in sounding(score) if pitch < MIDDLE_C]
        self.assertTrue(offsets)
        for offset in offsets:
            into_bar = offset % bar
            self.assertAlmostEqual(min(into_bar, bar - into_bar), 0, places=3)


class NotesKeptTest(PlayerScoreCase):
    def setUp(self):
        self.events = four_four_events()
        self.notes_file = performance(self.events, jitter=0.01)

    def test_keeps_every_note_of_the_performance(self):
        score, _ = player_score(self.notes_file)
        self.assertEqual(sorted(pitch for _, pitch, _ in sounding(score)), sorted(note["p"] for note in self.notes_file["notes"]))

    def test_shifts_every_pitch_by_the_transposition(self):
        score, _ = player_score(self.notes_file, transpose=2)
        self.assertEqual(
            sorted(pitch for _, pitch, _ in sounding(score)), sorted(note["p"] + 2 for note in self.notes_file["notes"])
        )

    def test_drops_a_note_the_transposition_moves_off_the_piano(self):
        self.notes_file["notes"].append({"t": LEAD_IN + 2.0, "d": 0.2, "p": 100, "v": 0.6})
        score, _ = player_score(self.notes_file, transpose=12)
        pitches = [pitch for _, pitch, _ in sounding(score)]
        self.assertNotIn(112, pitches)
        self.assertEqual(len(pitches), len(self.events))

    def test_writes_no_note_shorter_than_a_sixteenth_for_an_eighth_note_performance(self):
        score, _ = player_score(performance(eighth_note_events(), jitter=0.01))
        lengths = [item.quarterLength for item in score.recurse().notesAndRests]
        self.assertTrue(lengths)
        self.assertGreaterEqual(min(lengths), 0.25)


class WrittenValueTest(PlayerScoreCase):
    """Verovio plays a tuplet that is not a plain marked one at another length than written, and the page loses the recording."""

    @classmethod
    def setUpClass(cls):
        cls.score, _ = player_score(performance(mixed_events()))

    def test_writes_triplets_in_the_mixed_beats(self):
        self.assertTrue(any(item.duration.tuplets for item in self.score.recurse().notesAndRests))

    def test_writes_every_note_and_rest_as_a_plain_value_or_a_triplet_value(self):
        self.assertEqual(odd_values(self.score), [])

    def test_marks_where_every_tuplet_starts_and_stops(self):
        self.assertEqual(badly_marked(self.score), [])

    def test_writes_plain_and_triplet_values_around_a_triplet_with_a_rest_for_its_middle_note(self):
        score = self.assert_exact_positions(gapped_triplet_events())
        self.assertEqual(odd_values(score), [])
        self.assertEqual(badly_marked(score), [])

    def test_leaves_a_note_that_ends_on_a_third_of_a_beat_where_it_ends_before_a_rest(self):
        # a longer one would leave a rest that is no value of the triplet: from half the beat to its last third
        ends = make_score.filled(np.array([0, 16]), np.array([8, 24]), make_score.TATUMS // 2, True)
        self.assertEqual(list(ends), [8, 24])


class EngravedTest(unittest.TestCase):
    """Where the notes of a staff stop as a printed part writes them, in tatums, in 4/4 bars from tatum 0."""

    BEAT = make_score.TATUMS
    BAR = 4 * BEAT

    def engraved(self, starts: list, stops: list, let_go: list | None = None, triplets: bool = False) -> list:
        """The stops of the notes; each is let go where it stops unless `let_go` says otherwise."""
        ends = np.array(stops, dtype=object)
        let_go = np.array(stops if let_go is None else let_go)
        return list(make_score.engraved(np.array(starts, dtype=object), ends, let_go, 0, self.BAR, triplets))

    def test_stops_notes_struck_together_at_the_next_onset_when_they_end_at_different_points_before_it(self):
        self.assertEqual(self.engraved([0, 0, 0, 30], [10, 14, 20, 40]), [30, 30, 30, 40])

    def test_keeps_the_stop_of_a_note_held_a_beat_or_more_past_the_next_onset_and_stops_the_others_at_it(self):
        # the second note reaches 80, past a beat after the next onset at 48
        self.assertEqual(self.engraved([0, 0, 48], [40, 80, 60]), [48, 80, 60])

    def test_leaves_a_rest_for_a_gap_of_a_beat_or_more_after_a_chord(self):
        self.assertEqual(self.engraved([0, 48], [10, 58]), [10, 58])

    def test_fills_a_gap_of_less_than_a_beat_after_a_chord(self):
        self.assertEqual(self.engraved([0, 36], [20, 50]), [36, 50])

    def test_cuts_a_note_struck_more_than_a_beat_before_a_bar_line_at_it_even_when_let_go_after_it(self):
        self.assertEqual(self.engraved([2 * self.BEAT, 5 * self.BEAT], [5 * self.BEAT, 130], [5 * self.BEAT, 130]), [self.BAR, 130])

    def test_keeps_the_stop_past_the_bar_line_of_a_note_struck_within_the_beat_before_it(self):
        # an anticipation
        self.assertEqual(self.engraved([self.BAR - 16, self.BAR + 14], [self.BAR + 14, self.BAR + 24]), [self.BAR + 14, self.BAR + 24])

    def test_stops_a_note_of_the_last_beat_at_the_bar_line_when_let_go_just_after_it(self):
        # it would only reach the next onset past the bar line, but was let go within TIE_SLACK beats of it
        start = self.BAR - 16
        let_go = self.BAR + make_score.TIE_SLACK * self.BEAT - 2
        self.assertEqual(self.engraved([start, self.BAR + 14], [self.BAR - 6, self.BAR + 24], [let_go, self.BAR + 24]), [self.BAR, self.BAR + 24])

    def test_does_not_lengthen_a_note_on_a_third_of_a_beat_to_an_end_that_fits_rejects(self):
        start, onset = self.BEAT // 3, 30
        self.assertFalse(make_score.fits(start, onset, True))
        self.assertEqual(self.engraved([start, onset], [16, 40], triplets=True), [16, 40])

    def test_leaves_a_note_that_starts_on_a_fraction_as_it_was(self):
        self.assertEqual(self.engraved([0, Fraction(13, 2), 24], [10, Fraction(27, 2), 40]), [10, Fraction(27, 2), 40])

    def test_leaves_a_note_that_stops_on_a_fraction_as_it_was(self):
        self.assertEqual(self.engraved([0, 24], [Fraction(21, 2), 40]), [Fraction(21, 2), 40])

    def test_leaves_the_last_onset_of_the_staff_as_it_was(self):
        self.assertEqual(self.engraved([0, 24, 24], [20, 30, 50]), [24, 30, 50])


class WrittenFileTest(unittest.TestCase):
    """What Verovio reads: a voice that does not fill its bar, or a tuplet it does not know, moves every note after it."""

    PERFORMANCES = {
        "four four": lambda: performance(four_four_events(), jitter=0.01),
        "triplets": lambda: performance(triplet_events()),
        "triplets and sixteenths": lambda: performance(mixed_events()),
        "waltz": lambda: performance(waltz_events(), tempo=accelerating),
        "six eight": lambda: performance(compound_events()),
    }

    def test_fills_every_voice_of_every_bar_and_writes_only_known_tuplets(self):
        for name, played in self.PERFORMANCES.items():
            root = written(player_score(played())[0])
            with self.subTest(name):
                self.assertEqual([voice for voice in voice_lengths(root) if voice[2] != voice[3]], [])
                ratios = {(int(m.findtext("actual-notes")), int(m.findtext("normal-notes"))) for m in root.iter("time-modification")}
                self.assertLessEqual(ratios, TUPLETS)


class LayoutTest(PlayerScoreCase):
    def setUp(self):
        self.score, _ = player_score(performance(four_four_events()))

    def test_has_a_treble_staff_then_a_bass_staff(self):
        treble, bass = self.score.parts
        self.assertIsInstance(treble.flatten().getElementsByClass(clef.Clef).first(), clef.TrebleClef)
        self.assertIsInstance(bass.flatten().getElementsByClass(clef.Clef).first(), clef.BassClef)

    def test_splits_the_notes_at_middle_c(self):
        notes = sounding(self.score)
        self.assertTrue(all((pitch >= MIDDLE_C) == (staff == 0) for _, pitch, staff in notes))
        self.assertEqual({staff for *_, staff in notes}, {0, 1})


class ReadabilityTest(unittest.TestCase):
    """Lengths, voices and key signatures a pianist can read: a note held a little past its end is written as if let go on it."""

    def test_writes_a_legato_eighth_note_line_as_plain_eighths_in_one_voice_without_rests(self):
        notes_file = held_past_ends(eighth_note_events(), lambda event: OVERLAP if event[1] < 1 else 0)
        treble = player_score(notes_file)[0].parts[0]
        items = list(treble.recurse().notesAndRests)
        self.assertEqual([bar for bar in treble[stream.Measure] if visible_voices(bar) != 1], [])
        self.assertGreaterEqual(min(item.quarterLength for item in items), SIXTEENTH)
        self.assertEqual([item for item in items if isinstance(item, note.Rest)], [])

    def test_writes_a_note_let_go_just_after_its_beat_as_ending_on_the_beat(self):
        late = (5, 1)
        notes_file = held_past_ends(four_four_events(), lambda event: OVERLAP if event[:2] == late else 0)
        treble = player_score(notes_file)[0].parts[0].flatten()
        held = [item for item in treble.notes if float(treble.elementOffset(item)) == late[0]]
        self.assertEqual(len(held), 1)
        self.assertEqual(held[0].quarterLength, late[1])
        self.assertIsNone(held[0].tie)
        self.assertEqual([item for item in treble.getElementsByClass(note.Rest) if float(treble.elementOffset(item)) == sum(late)], [])

    def test_writes_a_held_bass_under_a_moving_arpeggio_in_at_most_two_voices(self):
        notes_file = held_past_ends(arpeggio_events(), lambda event: OVERLAP if event[1] < 1 else 0)
        bass = player_score(notes_file)[0].parts[1]
        voices = [visible_voices(bar) for bar in bass[stream.Measure]]
        self.assertTrue(voices)
        self.assertLessEqual(max(voices), MAX_VOICES)

    def test_writes_short_detached_chords_an_eighth_apart_as_eighths_without_sixteenths_or_rests(self):
        notes_file = held_past_ends(detached_chord_events(), lambda event: DETACHED - event[1] * BEAT_SECONDS if event[1] < 1 else 0)
        items = between_first_and_last_note(player_score(notes_file)[0].parts[0])
        self.assertTrue(items)
        self.assertEqual({item.quarterLength for item in items}, {EIGHTH})
        self.assertEqual([item for item in items if isinstance(item, note.Rest)], [])


class KeyChangeTest(unittest.TestCase):
    def test_changes_from_c_major_to_d_flat_major_at_the_bar_where_d_flat_starts_and_spells_it_with_flats(self):
        events = key_events(0, 0, BARS_PER_KEY) + key_events(1, BARS_PER_KEY, BARS_PER_KEY)
        score, _ = player_score(performance(events))
        signatures = key_signatures(score)
        self.assertEqual(signatures[0], (0, 0))
        changes = [offset for offset, sharps in signatures if sharps == D_FLAT_SHARPS]
        self.assertTrue(changes)
        change = changes[0]
        self.assertAlmostEqual(change, 4 * BARS_PER_KEY, delta=KEY_CHANGE_SLACK)
        self.assertEqual(change % 4, 0)
        sharp = [
            pitch.nameWithOctave
            for part in score.parts
            for item in part.flatten().notes
            if part.flatten().elementOffset(item) >= change
            for pitch in item.pitches
            if "#" in pitch.name
        ]
        self.assertEqual(sharp, [])

    def test_writes_the_seven_sharps_of_c_sharp_major_as_the_five_flats_of_d_flat_major(self):
        # music21 takes these notes for C sharp major
        score, _ = player_score(performance(key_events(1, 0, BARS_PER_KEY)))
        self.assertEqual(key_signatures(score), [(0, D_FLAT_SHARPS)])

    def test_keeps_one_key_signature_through_a_single_chromatic_bar(self):
        events = key_events(0, 0, 2 * BARS_PER_KEY, chromatic_bar=BARS_PER_KEY)
        score, _ = player_score(performance(events))
        self.assertEqual({sharps for offset, sharps in key_signatures(score)}, {0})


class TimemapTest(PlayerScoreCase):
    @classmethod
    def setUpClass(cls):
        cls.notes_file = performance(four_four_events(), tempo=accelerating, jitter=0.01)
        cls.score, cls.timemap = player_score(cls.notes_file)
        cls.quarters, cls.seconds = (np.array(column) for column in zip(*cls.timemap))

    def test_increases_strictly_in_quarters_and_in_seconds(self):
        self.assertGreaterEqual(len(self.timemap), 2)
        self.assertTrue((np.diff(self.quarters) > 0).all())
        self.assertTrue((np.diff(self.seconds) > 0).all())

    def test_covers_the_first_and_the_last_onset(self):
        onsets = [note["t"] for note in self.notes_file["notes"]]
        self.assertLessEqual(self.seconds[0], min(onsets))
        self.assertGreaterEqual(self.seconds[-1], max(onsets))

    def test_puts_the_first_downbeat_at_quarter_zero(self):
        self.assertEqual(self.quarters[0], 0)

    def test_maps_every_notes_position_to_within_50_ms_of_its_onset(self):
        onsets = defaultdict(list)
        for note in self.notes_file["notes"]:
            onsets[note["p"]].append(note["t"])
        offsets = defaultdict(list)
        for offset, pitch, _ in sounding(self.score):
            offsets[pitch].append(offset)
        self.assertEqual(set(offsets), set(onsets))
        for pitch, found in offsets.items():
            self.assertEqual(len(found), len(onsets[pitch]))
            for offset, onset in zip(sorted(found), sorted(onsets[pitch])):
                with self.subTest(pitch=pitch, onset=onset):
                    self.assertAlmostEqual(float(np.interp(offset, self.quarters, self.seconds)), onset, delta=ROUND_TRIP_TOLERANCE)


class EdgeCaseTest(unittest.TestCase):
    PERFORMANCES = {
        "one note": lambda: performance([(0, 1, 60, 0.6)]),
        "one chord": lambda: performance([(0, 1, pitch, 0.6) for pitch in (60, 64, 67)]),
        "two notes": lambda: performance([(0, 1, 60, 0.6), (1, 1, 62, 0.6)]),
        "three notes": lambda: performance([(beat, 1, 60 + beat, 0.6) for beat in range(3)]),
        "five notes": lambda: performance([(beat, 1, 60 + beat, 0.6) for beat in range(5)]),
        "a note at the very start": lambda: from_zero(performance(four_four_events())),
        "one note at the very start": lambda: from_zero(performance([(0, 1, 60, 0.6)])),
        "four minutes of silence": lambda: performance(four_four_events(2) + [(beat + 400, *rest) for beat, *rest in four_four_events(2)]),
        "240 beats a minute": lambda: performance(four_four_events(), tempo=steady(240)),
        "30 beats a minute": lambda: performance(four_four_events(), tempo=steady(30)),
    }

    def test_keeps_every_note_and_ties_the_score_to_the_whole_recording(self):
        for name, played in self.PERFORMANCES.items():
            with self.subTest(name):
                notes_file = played()
                score, timemap = player_score(notes_file)
                self.assertEqual(len(sounding(score)), len(notes_file["notes"]))
                quarters, seconds = (np.array(column) for column in zip(*timemap))
                self.assertGreaterEqual(len(timemap), 2)
                self.assertTrue((np.diff(quarters) > 0).all())
                self.assertTrue((np.diff(seconds) > 0).all())
                onsets = [note["t"] for note in notes_file["notes"]]
                self.assertGreaterEqual(seconds[0], 0)
                self.assertLessEqual(seconds[0], min(onsets))
                self.assertGreaterEqual(seconds[-1], max(onsets))

    def test_writes_a_single_note_at_quarter_zero(self):
        score, _ = player_score(performance([(0, 1, 60, 0.6)]))
        self.assertEqual([offset for offset, *_ in sounding(score)], [0])

    def test_starts_the_time_map_with_the_recording_when_the_first_bar_starts_before_it(self):
        # an upbeat on the fourth beat, struck as the recording starts: the bar it is in started 1.8 seconds earlier
        notes_file = from_zero(performance([event for event in four_four_events() if event[0] >= 3]))
        score, timemap = player_score(notes_file)
        self.assertEqual(timemap[0], [3, 0])
        self.assertEqual(min(offset for offset, *_ in sounding(score)), 3)
        self.assertTrue((np.diff(timemap, axis=0) > 0).all())


class BadInputTest(unittest.TestCase):
    def test_rejects_a_performance_without_notes(self):
        with self.assertRaises(BadInput):
            player_score({"version": 1, "duration": 0, "notes": [], "pedals": []})

    def test_rejects_a_performance_of_more_chords_than_it_places(self):
        with mock.patch.object(make_score, "MAX_CHORDS", 3):
            player_score(performance([(beat, 1, 60, 0.6) for beat in range(3)]))
            with self.assertRaises(BadInput):
                player_score(performance([(beat, 1, 60, 0.6) for beat in range(4)]))

    def test_rejects_a_performance_the_transposition_moves_off_the_piano(self):
        notes_file = performance([(0, 1, 100, 0.6), (1, 1, 101, 0.6), (2, 1, 102, 0.6)])
        for transpose, label in ((12, "above"), (-90, "below")):
            with self.subTest(label):
                with self.assertRaises(BadInput):
                    player_score(notes_file, transpose=transpose)


if __name__ == "__main__":
    unittest.main()
