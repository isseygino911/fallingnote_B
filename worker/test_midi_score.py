"""Tests for midi_score: a MIDI file in, a two-staff piano MusicXML score out."""
import argparse
import tempfile
import unittest
import xml.etree.ElementTree as ET
from fractions import Fraction
from pathlib import Path
from unittest import mock

import mido
from music21 import stream
from music21.exceptions21 import Music21Exception

from make_score import BadInput, midi_score

TICKS_PER_BEAT = 480
C5, D5, E5, C3, G3, B3, MIDDLE_C = 72, 74, 76, 48, 55, 59, 60
MORE_QUARTERS_THAN_A_SCORE_HOLDS = 20_001
Event = tuple[int, mido.Message | mido.MetaMessage]
Meta = tuple[int, mido.MetaMessage]


def delta_track(events: list[Event]) -> mido.MidiTrack:
    """A track of (absolute tick, message) events, in the order given."""
    track = mido.MidiTrack()
    now = 0
    for tick, message in events:
        track.append(message.copy(time=tick - now))
        now = tick
    return track


def midi_track(notes: list[tuple[int, int, int]], meta: list[Meta] = (), channel: int = 0) -> mido.MidiTrack:
    """A track of (start tick, length in ticks, pitch) notes and (tick, message) meta messages."""
    events = sorted(
        [(tick, -1, message) for tick, message in meta]
        + [(start, 1, mido.Message("note_on", note=pitch, velocity=64, channel=channel)) for start, _, pitch in notes]
        + [(start + length, 0, mido.Message("note_off", note=pitch, channel=channel)) for start, length, pitch in notes],
        key=lambda event: event[:2],
    )
    return delta_track([(tick, message) for tick, _, message in events])


def quarters(pitches: list[int], late: int = 0) -> list[tuple[int, int, int]]:
    """One quarter note per pitch from tick 0, each starting `late` ticks after its beat."""
    return [(i * TICKS_PER_BEAT + late, TICKS_PER_BEAT - late, pitch) for i, pitch in enumerate(pitches)]


def pitched(measure: ET.Element) -> list[ET.Element]:
    return [note for note in measure.findall("note") if note.find("rest") is None]


def pitched_notes(root: ET.Element) -> list[ET.Element]:
    return [note for measure in root.iter("measure") for note in pitched(measure)]


def name(note: ET.Element) -> str:
    return note.findtext("pitch/step") + note.findtext("pitch/octave")


def accidentals(root: ET.Element) -> list[tuple[str, str | None]]:
    """(pitch name, written accidental or None) of every pitched note, in the file's order."""
    return [(name(note), note.findtext("accidental")) for note in pitched_notes(root)]


def placed(root: ET.Element) -> list[tuple[str, int, Fraction, Fraction]]:
    """(pitch name, measure number from 1, onset from the bar line, length), the last two in quarters, of every pitched note.

    Follows <backup> and <forward>, so a note in another voice is placed where it sounds.
    """
    result = []
    divisions = 1
    for number, measure in enumerate(root.find("part").findall("measure"), 1):
        divisions = int(measure.findtext("attributes/divisions", divisions))
        cursor = start = Fraction(0)
        for element in measure:
            span = Fraction(int(element.findtext("duration", 0)), divisions)
            if element.tag == "backup":
                cursor -= span
            elif element.tag == "forward":
                cursor += span
            elif element.tag == "note" and element.find("grace") is None:
                if element.find("chord") is None:
                    start = cursor
                    cursor += span
                if element.find("rest") is None:
                    result.append((name(element), number, start, span))
    return result


def onsets(root: ET.Element) -> list[tuple[str, int, Fraction]]:
    return [(pitch, number, start) for pitch, number, start, _ in placed(root)]


def voices_by_staff(root: ET.Element) -> dict[str, set[str]]:
    """The voice numbers of every note and rest on each staff."""
    result: dict[str, set[str]] = {}
    for note in root.iter("note"):
        result.setdefault(note.findtext("staff"), set()).add(note.findtext("voice"))
    return result


def spelling(root: ET.Element, octave: int) -> list[tuple[str, str]]:
    """(step, alter) of every pitched note in `octave`."""
    return [
        (note.findtext("pitch/step"), note.findtext("pitch/alter", "0"))
        for note in pitched_notes(root)
        if note.findtext("pitch/octave") == str(octave)
    ]


def staves_by_pitch(root: ET.Element) -> dict[str, set[str]]:
    result: dict[str, set[str]] = {}
    for note in pitched_notes(root):
        result.setdefault(name(note), set()).add(note.findtext("staff"))
    return result


def key_signature(key: str, tick: int = 0) -> Meta:
    return tick, mido.MetaMessage("key_signature", key=key)


def time_signature(tick: int, numerator: int, denominator: int = 4) -> Meta:
    return tick, mido.MetaMessage("time_signature", numerator=numerator, denominator=denominator)


def note_on(tick: int, pitch: int, velocity: int = 64) -> Event:
    return tick, mido.Message("note_on", note=pitch, velocity=velocity)


def note_off(tick: int, pitch: int) -> Event:
    return tick, mido.Message("note_off", note=pitch)


def overlapping_bass() -> list[tuple[int, int, int]]:
    """G3 sounds inside the half note C3, so the bass staff needs a second voice, which starts with a filler rest."""
    return [(0, 2 * TICKS_PER_BEAT, C3), (TICKS_PER_BEAT, TICKS_PER_BEAT, G3)]


class MidiScoreCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)

    def run_midi_score(self, midi: Path) -> ET.Element:
        out = self.dir / "score.musicxml"
        midi_score(argparse.Namespace(midi=midi, out=out))
        return ET.parse(out).getroot()

    def score(self, *tracks: mido.MidiTrack, midi_type: int = 1) -> ET.Element:
        midi = self.dir / "performance.mid"
        file = mido.MidiFile(type=midi_type, ticks_per_beat=TICKS_PER_BEAT)
        file.tracks.extend(tracks)
        file.save(midi)
        return self.run_midi_score(midi)


class UnreadableInputTest(MidiScoreCase):
    def test_rejects_a_file_that_is_not_midi(self):
        garbage = self.dir / "garbage.mid"
        garbage.write_bytes(b"\x13\x37 definitely not a midi file \xff\x00")
        with self.assertRaises(BadInput):
            self.run_midi_score(garbage)

    def test_rejects_a_midi_without_notes(self):
        with self.assertRaises(BadInput):
            self.score(mido.MidiTrack([mido.MetaMessage("set_tempo", tempo=500000)]))

    def test_rejects_a_midi_that_music21_cannot_build_into_a_score(self):
        with mock.patch.object(stream.Stream, "makeBeams", side_effect=Music21Exception("cannot notate")):
            with self.assertRaises(BadInput):
                self.score(midi_track(quarters([C5, C5, C5, C5])))

    def test_rejects_a_midi_longer_than_a_score_holds(self):
        long_note = (MORE_QUARTERS_THAN_A_SCORE_HOLDS * TICKS_PER_BEAT, TICKS_PER_BEAT, C5)
        with self.assertRaises(BadInput):
            self.score(midi_track([long_note]))


class LayoutTest(MidiScoreCase):
    def setUp(self):
        super().setUp()
        self.root = self.score(midi_track(quarters([C5, C3, C5, C3])))

    def test_is_one_piano_part_with_two_staves(self):
        self.assertEqual(len(self.root.findall("part")), 1)
        self.assertEqual(self.root.findtext("part/measure/attributes/staves"), "2")

    def test_puts_a_treble_clef_on_staff_one_and_a_bass_clef_on_staff_two(self):
        clefs = {clef.get("number"): clef.findtext("sign") for clef in self.root.findall("part/measure/attributes/clef")}
        self.assertEqual(clefs, {"1": "G", "2": "F"})

    def test_puts_every_note_on_a_staff(self):
        notes = pitched_notes(self.root)
        self.assertTrue(notes)
        self.assertTrue(all(note.findtext("staff") in ("1", "2") for note in notes))

    def test_writes_a_key_signature_in_the_first_measure(self):
        self.assertIsNotNone(self.root.find("part/measure/attributes/key/fifths"))

    def test_writes_no_title(self):
        self.assertFalse(self.root.findtext("work/work-title"))

    def test_ends_at_the_last_note_however_long_the_track_idles_after_it(self):
        track = midi_track(quarters([C5]))
        track.append(mido.MetaMessage("end_of_track", time=10_000_000))
        self.assertEqual(len(self.score(track).findall("part/measure")), 1)


class HandSplitTest(MidiScoreCase):
    def test_splits_one_track_at_middle_c(self):
        root = self.score(midi_track(quarters([C5, C3, MIDDLE_C, B3])))
        self.assertEqual(staves_by_pitch(root), {"C5": {"1"}, "C3": {"2"}, "C4": {"1"}, "B3": {"2"}})

    def test_splits_a_format_zero_file_at_middle_c(self):
        root = self.score(midi_track(quarters([C5, C3, MIDDLE_C, B3])), midi_type=0)
        self.assertEqual(staves_by_pitch(root), {"C5": {"1"}, "C3": {"2"}, "C4": {"1"}, "B3": {"2"}})

    def test_gives_each_of_two_tracks_one_staff_by_average_pitch(self):
        right = midi_track(quarters([B3, 76, 79, 76]))
        left = midi_track(quarters([C3, 43, 48, 43]))
        for tracks in ((right, left), (left, right)):
            with self.subTest(right_track_first=tracks[0] is right):
                staves = staves_by_pitch(self.score(*tracks))
                self.assertEqual(staves["B3"], {"1"})
                self.assertEqual(staves["E5"], {"1"})
                self.assertEqual(staves["C3"], {"2"})
                self.assertEqual(staves["G2"], {"2"})

    def test_does_not_count_a_track_of_only_meta_messages_as_a_hand(self):
        conductor = mido.MidiTrack([mido.MetaMessage("set_tempo", tempo=500000), mido.MetaMessage("time_signature", numerator=4, denominator=4)])
        right = midi_track(quarters([B3, 76, 79, 76]))
        left = midi_track(quarters([C3, 43, 48, 43]))
        staves = staves_by_pitch(self.score(conductor, right, left))
        self.assertEqual(staves["B3"], {"1"})
        self.assertEqual(staves["C3"], {"2"})

    def test_merges_three_tracks_and_splits_them_at_middle_c(self):
        root = self.score(
            midi_track(quarters([76, 76])),
            midi_track(quarters([MIDDLE_C, B3])),
            midi_track(quarters([C3, C3])),
        )
        self.assertEqual(staves_by_pitch(root), {"E5": {"1"}, "C4": {"1"}, "B3": {"2"}, "C3": {"2"}})

    def test_ignores_a_drum_track(self):
        root = self.score(
            midi_track(quarters([C5, 74, 76, 77])),
            midi_track(quarters([36, 38, 36, 38]), channel=9),
        )
        self.assertEqual([name(note) for note in pitched_notes(root)], ["C5", "D5", "E5", "F5"])

    def test_writes_one_note_for_merged_tracks_doubling_the_same_note(self):
        melody = quarters([C5, 74, 76, 77])
        root = self.score(midi_track(melody), midi_track(melody), midi_track(quarters([C3, C3, C3, C3])))
        treble = [name(note) for note in pitched_notes(root) if note.findtext("staff") == "1"]
        self.assertEqual(treble, ["C5", "D5", "E5", "F5"])


class NoteOnOffTest(MidiScoreCase):
    def test_pairs_a_key_struck_again_while_held_first_in_first_out(self):
        track = delta_track([note_on(0, C5), note_on(480, C5), note_off(960, C5), note_off(1440, C5)])
        root = self.score(track)
        self.assertEqual(
            sorted(placed(root)),
            [("C5", 1, Fraction(0), Fraction(2)), ("C5", 1, Fraction(1), Fraction(2))],
        )

    def test_takes_a_note_on_with_velocity_zero_as_a_note_off(self):
        track = delta_track([note_on(0, C5), note_on(480, C5, velocity=0), note_on(480, D5), note_on(960, D5, velocity=0)])
        root = self.score(track)
        self.assertEqual(onsets(root), [("C5", 1, Fraction(0)), ("D5", 1, Fraction(1))])
        self.assertEqual([note.findtext("type") for note in pitched(root.find("part/measure"))], ["quarter", "quarter"])


class GridTest(MidiScoreCase):
    def test_snaps_a_note_to_the_sextuplet_position_nearest_it(self):
        root = self.score(midi_track([(0, 400, C5), (400, 80, D5), (480, 480, E5)]))
        sextuplet_note = next(note for note in pitched_notes(root) if name(note) == "D5")
        self.assertIsNotNone(sextuplet_note.find("time-modification"))
        # five sixths of a quarter have no value of their own: the C5 is an eighth tied to a triplet eighth
        self.assertEqual(
            [(pitch, position, length) for pitch, _, position, length in placed(root)],
            [
                ("C5", Fraction(0), Fraction(1, 2)),
                ("C5", Fraction(1, 2), Fraction(1, 3)),
                ("D5", Fraction(5, 6), Fraction(1, 6)),
                ("E5", Fraction(1), Fraction(1)),
            ],
        )
        tied = [[tie.get("type") for tie in note.findall("tie")] for note in pitched_notes(root) if name(note) == "C5"]
        self.assertEqual(tied, [["start"], ["stop"]])

    def test_writes_a_thirty_second_note(self):
        root = self.score(midi_track([(0, 60, C5), (480, 480, D5)]))
        first = pitched_notes(root)[0]
        self.assertEqual((name(first), first.findtext("type")), ("C5", "32nd"))


class RestTest(MidiScoreCase):
    def setUp(self):
        super().setUp()
        self.root = self.score(midi_track(overlapping_bass()))
        self.bass_rests = [
            (int(note.findtext("voice")), note)
            for note in self.root.iter("note")
            if note.findtext("staff") == "2" and note.find("rest") is not None
        ]
        self.first_voice = min(int(note.findtext("voice")) for note in self.root.iter("note") if note.findtext("staff") == "2")

    def test_hides_the_rests_of_every_voice_but_the_first_of_a_staff(self):
        other = [note for voice, note in self.bass_rests if voice != self.first_voice]
        self.assertTrue(other)
        self.assertTrue(all(note.get("print-object") == "no" for note in other))

    def test_shows_the_rests_of_the_first_voice_of_a_staff(self):
        first = [note for voice, note in self.bass_rests if voice == self.first_voice]
        self.assertTrue(first)
        self.assertTrue(all(note.get("print-object") != "no" for note in first))


class VoiceTest(MidiScoreCase):
    def test_gives_every_voice_a_measure_mentions_at_least_one_note(self):
        both_hands = [(0, 2 * TICKS_PER_BEAT, C5), (TICKS_PER_BEAT, TICKS_PER_BEAT, D5), (4 * TICKS_PER_BEAT, TICKS_PER_BEAT, E5)]
        scores = {
            "bass only": midi_track(overlapping_bass()),
            "both hands, two bars": midi_track(both_hands + overlapping_bass()),
        }
        for label, track in scores.items():
            with self.subTest(label):
                for measure in self.score(track).iter("measure"):
                    with_notes = {(note.findtext("staff"), note.findtext("voice")) for note in measure.findall("note")}
                    mentioned = {
                        (element.findtext("staff"), element.findtext("voice"))
                        for element in measure
                        if element.tag != "note" and element.findtext("voice") is not None
                    }
                    self.assertLessEqual(mentioned, with_notes)

    def test_keeps_a_legato_line_with_uneven_timing_in_one_voice_per_staff(self):
        starts = [0, 490, 965, 1455, 1925, 2400]
        notes = [(start, end - start, pitch) for start, end, pitch in zip(starts, starts[1:], [C5, D5, E5, C5, D5])]
        voices = voices_by_staff(self.score(midi_track(notes)))
        self.assertEqual({staff: len(numbers) for staff, numbers in voices.items()}, {"1": 1, "2": 1})


class AccidentalTest(MidiScoreCase):
    def test_writes_no_accidental_for_a_note_of_the_key(self):
        root = self.score(midi_track(quarters([70, 75, 68, 73]), [key_signature("Ab")]))
        self.assertEqual(accidentals(root), [("B4", None), ("E5", None), ("A4", None), ("D5", None)])

    def test_writes_a_natural_for_a_note_the_key_alters(self):
        root = self.score(midi_track(quarters([70, D5, 68, 75]), [key_signature("Ab")]))
        self.assertEqual(accidentals(root), [("B4", None), ("D5", "natural"), ("A4", None), ("E5", None)])

    def test_writes_no_accidental_for_the_notes_of_c_major(self):
        root = self.score(midi_track(quarters([C5, D5, E5, C5]), [key_signature("C")]))
        self.assertEqual([accidental for _, accidental in accidentals(root)], [None] * 4)

    def test_writes_an_accidental_only_on_the_first_of_a_repeated_note_in_a_bar(self):
        root = self.score(midi_track(quarters([66, 66, 66, 66]), [key_signature("C")]))
        self.assertEqual(accidentals(root), [("F4", "sharp"), ("F4", None), ("F4", None), ("F4", None)])


class KeyTest(MidiScoreCase):
    def test_takes_the_key_from_the_file(self):
        root = self.score(midi_track(quarters([C5, C3, C5, C3]), [key_signature("Eb")]))
        self.assertEqual(root.findtext("part/measure/attributes/key/fifths"), "-3")

    def test_estimates_the_key_when_the_file_has_none(self):
        g_major = [67, 71, 74, 71, 67, 69, 66, 67, 74, 71, 67, 55, 59, 62, 55]
        root = self.score(midi_track(quarters(g_major)))
        self.assertEqual(root.findtext("part/measure/attributes/key/fifths"), "1")

    def test_follows_a_key_change(self):
        change = 2 * 4 * TICKS_PER_BEAT
        root = self.score(midi_track(quarters([C5] * 12), [key_signature("C"), key_signature("G", change)]))
        third = root.findall("part/measure")[2]
        self.assertEqual(third.findtext("attributes/key/fifths"), "1")

    def test_starts_a_key_change_that_falls_mid_bar_at_the_next_bar_line(self):
        root = self.score(midi_track(quarters([C5] * 8), [key_signature("C"), key_signature("G", 2 * TICKS_PER_BEAT)]))
        first, second = root.findall("part/measure")
        self.assertEqual(len(first.findall("attributes")), 1)
        self.assertEqual(first.findtext("attributes/key/fifths"), "0")
        self.assertEqual(second.findtext("attributes/key/fifths"), "1")

    def test_writes_no_new_key_where_the_file_repeats_the_key_in_force(self):
        change = 2 * 4 * TICKS_PER_BEAT
        root = self.score(midi_track(quarters([C5] * 12), [key_signature("Ab"), key_signature("Ab", change)]))
        measures = root.findall("part/measure")
        self.assertEqual(measures[0].findtext("attributes/key/fifths"), "-4")
        self.assertIsNone(measures[2].find("attributes/key"))

    def test_still_writes_a_key_where_the_file_changes_it_after_a_repeat(self):
        change = 2 * 4 * TICKS_PER_BEAT
        root = self.score(midi_track(quarters([C5] * 12), [key_signature("Ab"), key_signature("F", change)]))
        self.assertEqual(root.findall("part/measure")[2].findtext("attributes/key/fifths"), "-1")

    def test_spells_a_sharp_in_d_minor(self):
        root = self.score(midi_track(quarters([74, 73, 74, 77]), [key_signature("Dm")]))
        self.assertEqual(spelling(root, 5), [("D", "0"), ("C", "1"), ("D", "0"), ("F", "0")])

    def test_spells_a_sharp_in_g_minor(self):
        root = self.score(midi_track(quarters([67, 66, 67, 70]), [key_signature("Gm")]))
        self.assertEqual(spelling(root, 4), [("G", "0"), ("F", "1"), ("G", "0"), ("B", "-1")])

    def test_spells_a_flat_in_e_flat_major(self):
        root = self.score(midi_track(quarters([63, 68, 67, 63]), [key_signature("Eb")]))
        self.assertIn(("A", "-1"), spelling(root, 4))
        self.assertNotIn(("G", "1"), spelling(root, 4))


class TimeSignatureTest(MidiScoreCase):
    def beats(self, root: ET.Element) -> list[str | None]:
        return [measure.findtext("attributes/time/beats") for measure in root.findall("part/measure")]

    def test_takes_the_time_signature_from_the_file(self):
        root = self.score(midi_track(quarters([C5, C5, C5]), [time_signature(0, 3)]))
        self.assertEqual(root.findtext("part/measure/attributes/time/beats"), "3")
        self.assertEqual(root.findtext("part/measure/attributes/time/beat-type"), "4")

    def test_defaults_to_four_four(self):
        root = self.score(midi_track(quarters([C5, C5, C5, C5])))
        self.assertEqual(root.findtext("part/measure/attributes/time/beats"), "4")
        self.assertEqual(root.findtext("part/measure/attributes/time/beat-type"), "4")

    def test_follows_a_time_signature_change(self):
        meta = [time_signature(0, 3), time_signature(2 * 3 * TICKS_PER_BEAT, 4)]
        root = self.score(midi_track(quarters([C5] * 10), meta))
        measures = root.findall("part/measure")
        self.assertEqual(measures[0].findtext("attributes/time/beats"), "3")
        self.assertEqual(measures[2].findtext("attributes/time/beats"), "4")

    def test_starts_a_time_signature_that_falls_mid_bar_at_the_next_bar_line(self):
        meta = [time_signature(0, 4), time_signature(2 * TICKS_PER_BEAT, 3)]
        root = self.score(midi_track(quarters([C5] * 7), meta))
        measures = root.findall("part/measure")
        self.assertEqual(len(measures), 2)
        self.assertEqual(measures[0].findtext("attributes/time/beats"), "4")
        self.assertEqual(measures[1].findtext("attributes/time/beats"), "3")
        self.assertEqual(
            [(number, position) for _, number, position in onsets(root)],
            [(1, Fraction(i)) for i in range(4)] + [(2, Fraction(i)) for i in range(3)],
        )

    def test_starts_a_change_that_falls_mid_bar_of_a_changed_meter_at_that_meter_next_bar_line(self):
        # 4/4 for quarters 0-4, 3/4 from quarter 4 (bars at 4 and 7), then 4/4 asked for at quarter 8, so it starts at 10
        meta = [time_signature(0, 4), time_signature(4 * TICKS_PER_BEAT, 3), time_signature(8 * TICKS_PER_BEAT, 4)]
        root = self.score(midi_track(quarters([C5] * 12), meta))
        self.assertEqual(self.beats(root), ["4", "3", None, "4"])

    def test_takes_the_last_of_two_changes_inside_one_bar(self):
        meta = [time_signature(0, 4), time_signature(TICKS_PER_BEAT, 3), time_signature(2 * TICKS_PER_BEAT, 2)]
        root = self.score(midi_track(quarters([C5] * 8), meta))
        self.assertEqual(self.beats(root), ["4", "2", None])


class RhythmTest(MidiScoreCase):
    def test_ties_a_note_across_the_bar_line(self):
        root = self.score(midi_track([(3 * TICKS_PER_BEAT, 2 * TICKS_PER_BEAT, C5)]))
        self.assertEqual([name(note) for note in pitched_notes(root)], ["C5", "C5"])
        first, second = (pitched(measure) for measure in root.findall("part/measure")[:2])
        self.assertEqual(first[-1].find("tie").get("type"), "start")
        self.assertEqual(second[0].find("tie").get("type"), "stop")

    def test_quantizes_a_slightly_late_performance_to_the_beat(self):
        root = self.score(midi_track(quarters([C5, 74, 76, 77], late=10)))
        first = root.find("part/measure")
        self.assertEqual([note.findtext("type") for note in pitched(first)], ["quarter"] * 4)
        self.assertFalse({"64th", "128th"} & {note.findtext("type") for note in root.iter("note")})

    def test_does_not_write_a_very_short_note_as_a_grace_note(self):
        notes = [(0, TICKS_PER_BEAT, C5), (TICKS_PER_BEAT, 5, 74), (2 * TICKS_PER_BEAT, TICKS_PER_BEAT, 76)]
        root = self.score(midi_track(notes))
        self.assertEqual(root.findall(".//grace"), [])
        self.assertLessEqual({("C5", 1, Fraction(0)), ("E5", 1, Fraction(2))}, set(onsets(root)))

    def test_writes_no_empty_bar_after_notes_that_fill_the_last_bar(self):
        root = self.score(midi_track(quarters([C5] * 8)))
        self.assertEqual(len(root.findall("part/measure")), 2)


if __name__ == "__main__":
    unittest.main()
