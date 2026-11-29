"""Tests for make_score.py: finish_score, cuts, piano_score's written values and tuplet groups, drop_chord_beams, and the command line."""
import json
import random
import subprocess
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET
from fractions import Fraction
from pathlib import Path

import numpy as np
from music21 import meter

from make_score import BAD_INPUT_EXIT, cuts, drop_chord_beams, finish_score, piano_score
from test_player_score import badly_marked, four_four_events, odd_values, performance, tuplet_marks

SCRIPT = Path(__file__).with_name("make_score.py")
KEY = "<key><fifths>-3</fifths></key>"
TITLE = "Tom & Jerry <live> \"1\""
SEMITONES = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}
# Krumhansl-Kessler key profiles, from the tonic up
KK_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]


def score_xml(key: str = KEY) -> str:
    return (
        "<score-partwise><work><work-title>performance</work-title></work><part id=\"P1\">"
        f"<measure number=\"1\"><attributes><divisions>4</divisions>{key}</attributes></measure>"
        "</part></score-partwise>"
    )


def run_script(*args: str | Path) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, str(SCRIPT), *map(str, args)], capture_output=True, text=True)


def run_score(notes_file: dict, out_dir: Path, *options: str) -> subprocess.CompletedProcess:
    notes = out_dir / "notes.json"
    notes.write_text(json.dumps(notes_file))
    return run_script("score", notes, out_dir, "--title", TITLE, *options)


def written_pitches(musicxml: Path) -> set[int]:
    """The MIDI pitches of the notes in a MusicXML file."""
    return {
        12 * (int(p.findtext("octave")) + 1) + SEMITONES[p.findtext("step")] + int(float(p.findtext("alter", "0")))
        for p in ET.parse(musicxml).getroot().iter("pitch")
    }


class FinishScoreTest(unittest.TestCase):
    def finish(self, xml: str, title: str) -> str:
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "source.musicxml"
            out = Path(tmp) / "score.musicxml"
            source.write_text(xml)
            finish_score(source, out, title)
            return out.read_text()

    def test_sets_and_escapes_the_title(self):
        finished = self.finish(score_xml(), TITLE)
        self.assertIn("Tom &amp; Jerry &lt;live&gt;", finished)
        self.assertEqual(ET.fromstring(finished).findtext("work/work-title"), TITLE)

    def test_fails_when_the_first_measure_has_no_key(self):
        with self.assertRaises(SystemExit) as failure:
            self.finish(score_xml(key=""), "Title")
        self.assertIn("key signature", failure.exception.code)


class CutsTest(unittest.TestCase):
    def assert_cuts(self, start: str, end: str, *expected: str) -> None:
        self.assertEqual(cuts(Fraction(start), Fraction(end)), [Fraction(cut) for cut in expected])

    def test_leaves_what_starts_and_ends_on_halves_of_a_quarter(self):
        self.assert_cuts("0", "5/4")
        self.assert_cuts("3/8", "7/2")

    def test_leaves_one_or_two_parts_of_a_triplet(self):
        self.assert_cuts("0", "1/3")
        self.assert_cuts("1/3", "1")
        self.assert_cuts("1/2", "2/3")
        self.assert_cuts("7/6", "3/2")

    def test_leaves_the_parts_of_a_run_in_fives(self):
        self.assert_cuts("4/5", "8/5")

    def test_cuts_between_a_triplet_and_a_sixteenth_at_the_half_beat(self):
        self.assert_cuts("1/3", "3/4", "1/2")
        self.assert_cuts("1/4", "2/3", "1/2")
        self.assert_cuts("0", "5/6", "1/2")

    def test_cuts_a_triplet_value_that_crosses_a_beat_at_the_beat(self):
        self.assert_cuts("2/3", "4/3", "1")
        self.assert_cuts("0", "4/3", "1")

    def test_cuts_at_the_strongest_points_first(self):
        self.assert_cuts("1/3", "23/6", "1", "2", "3", "7/2")


class WrittenValueTest(unittest.TestCase):
    """Verovio plays a tuplet that is not a plain marked triplet at another length than written."""

    # (offset, length, MIDI pitch): between triplet points and sixteenths, over a beat and over the bar line
    TREBLE = [
        (Fraction(0), Fraction(5, 6), 72),
        (Fraction(1, 3), Fraction(5, 12), 76),
        (Fraction(1), Fraction(1, 3), 79),
        (Fraction(4, 3), Fraction(1, 3), 79),
        (Fraction(5, 3), Fraction(1, 3), 79),
        (Fraction(4, 3), Fraction(1, 3), 71),
        (Fraction(9, 4), Fraction(1, 4), 71),
        (Fraction(8, 3), Fraction(5, 3), 74),
    ]

    @classmethod
    def setUpClass(cls):
        cls.score = piano_score(cls.TREBLE, [(Fraction(0), Fraction(4), 48)], [], [(Fraction(0), meter.TimeSignature("4/4"))])

    def test_writes_every_note_and_rest_as_a_plain_value_or_a_triplet_value(self):
        self.assertEqual(odd_values(self.score), [])

    def test_marks_where_every_tuplet_starts_and_stops(self):
        self.assertEqual(badly_marked(self.score), [])

    def test_keeps_every_note_where_it_starts_and_as_long_in_all_its_tied_pieces(self):
        treble = self.score.parts[0].flatten()
        pieces = [(Fraction(treble.elementOffset(note)), Fraction(note.quarterLength), note.tie, pitch.midi) for note in treble.notes for pitch in note.pitches]
        starts = {(offset, midi) for offset, _, tie, midi in pieces if tie is None or tie.type == "start"}
        self.assertEqual(starts, {(offset, midi) for offset, _, midi in self.TREBLE})
        for sounding in {midi for *_, midi in self.TREBLE}:
            with self.subTest(pitch=sounding):
                self.assertEqual(
                    sum(length for _, length, _, midi in pieces if midi == sounding),
                    sum(length for _, length, midi in self.TREBLE if midi == sounding),
                )


class TupletGroupTest(unittest.TestCase):
    def test_stops_a_group_of_triplets_at_the_beat_as_the_beam_does(self):
        # triplet eighths from the half of the second beat: Verovio plays the eighth after a group that runs on to it as a triplet
        off_beat = [(Fraction(3, 2) + Fraction(third, 3), Fraction(1, 3), 76 + third) for third in range(3)]
        after = [(Fraction(5, 2), Fraction(1, 2), 79), (Fraction(3), Fraction(1), 81)]
        score = piano_score(off_beat + after, [(Fraction(0), Fraction(4), 48)], [], [(Fraction(0), meter.TimeSignature("4/4"))])
        # a rest; a triplet eighth and a sixteenth up to the beat; the sixteenth it is tied to and a triplet eighth; the rest
        self.assertEqual(tuplet_marks(score)[0], ".<><>..")


class DropChordBeamsTest(unittest.TestCase):
    def test_keeps_beams_only_on_the_first_note_of_a_chord(self):
        root = ET.fromstring(
            "<measure>"
            "<note><beam number='1'>begin</beam></note>"
            "<note><chord/><beam number='1'>begin</beam></note>"
            "<note><beam number='1'>end</beam></note>"
            "</measure>"
        )
        drop_chord_beams(root)
        self.assertEqual([[b.text for b in n.findall("beam")] for n in root.iter("note")], [["begin"], [], ["end"]])


class ScoreCommandTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.out_dir = Path(tmp.name)
        cls.notes_file = performance(four_four_events())
        cls.result = run_score(cls.notes_file, cls.out_dir)

    def test_succeeds(self):
        self.assertEqual(self.result.returncode, 0, self.result.stderr)

    def test_writes_a_score_titled_with_the_title_option(self):
        root = ET.parse(self.out_dir / "score.musicxml").getroot()
        self.assertEqual(root.findtext("work/work-title"), TITLE)

    def test_writes_a_score_of_one_piano_part_with_two_staves(self):
        root = ET.parse(self.out_dir / "score.musicxml").getroot()
        self.assertEqual(root.findtext("part/measure/attributes/staves"), "2")

    def test_writes_every_pitch_of_the_performance(self):
        self.assertEqual(written_pitches(self.out_dir / "score.musicxml"), {note["p"] for note in self.notes_file["notes"]})

    def test_writes_a_time_map_of_quarters_and_seconds_that_strictly_increase(self):
        anchors = json.loads((self.out_dir / "timemap.json").read_text())
        self.assertGreaterEqual(len(anchors), 2)
        self.assertTrue(all(len(anchor) == 2 for anchor in anchors))
        quarters, seconds = zip(*anchors)
        self.assertTrue((np.diff(quarters) > 0).all())
        self.assertTrue((np.diff(seconds) > 0).all())

    def test_shifts_every_pitch_by_the_transpose_option(self):
        with tempfile.TemporaryDirectory() as tmp:
            result = run_score(self.notes_file, Path(tmp), "--transpose", "3")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(
                written_pitches(Path(tmp) / "score.musicxml"), {note["p"] + 3 for note in self.notes_file["notes"]}
            )


class SongKeyTest(unittest.TestCase):
    C_SCALE = [60, 62, 64, 65, 67, 69, 71, 72]
    C_TRIAD = [60, 64, 67]
    A_HARMONIC_MINOR = [57, 59, 60, 62, 64, 65, 68, 69]
    A_TRIAD = [57, 60, 64]
    # a real song in C major: how many notes of each pitch class it plays, from C up (F natural about three times F sharp)
    SONG_COUNTS = {60: 133, 62: 118, 64: 196, 65: 96, 66: 32, 67: 206, 69: 186, 71: 104}
    SONG_NOTE = 0.25
    # the held notes that make G and A the pitch classes of most duration
    SONG_HELD = [(67, 6), (69, 4)]
    SONG_HELD_LENGTH = 4.0

    @staticmethod
    def one_after_another(events: list[tuple[float, int]]) -> dict:
        """The notes file of (length, MIDI pitch) events, each starting as the one before stops."""
        notes, start = [], 0.0
        for length, midi in events:
            notes.append({"t": start, "d": length, "p": midi, "v": 0.6})
            start += length
        return {"version": 1, "duration": start, "notes": notes, "pedals": []}

    @classmethod
    def exercise(cls, scale: list[int], triad: list[int], shift: int = 0) -> dict:
        """A scale of short notes, then the triad of its tonic held long."""
        return cls.one_after_another([(0.5, midi + shift) for midi in scale] + [(4.0, midi + shift) for midi in triad])

    @classmethod
    def song(cls) -> dict:
        events = [(cls.SONG_NOTE, midi) for midi, count in cls.SONG_COUNTS.items() for _ in range(count)]
        events += [(cls.SONG_HELD_LENGTH, midi) for midi, count in cls.SONG_HELD for _ in range(count)]
        random.Random(0).shuffle(events)
        return cls.one_after_another(events)

    @staticmethod
    def profile_fit(notes_file: dict, tonic: int) -> float:
        """How well a plain match of the seconds each pitch class sounds with the major profile on `tonic` fits."""
        seconds = np.zeros(12)
        for note in notes_file["notes"]:
            seconds[note["p"] % 12] += note["d"]
        return np.corrcoef(seconds, np.roll(KK_MAJOR, tonic))[0, 1]

    def run_key(self, notes_file: dict) -> subprocess.CompletedProcess:
        with tempfile.TemporaryDirectory() as tmp:
            notes = Path(tmp) / "notes.json"
            notes.write_text(json.dumps(notes_file))
            result = run_script("key", notes)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result

    def assert_key(self, notes_file: dict, tonic: int, mode: str) -> None:
        self.assertEqual(json.loads(self.run_key(notes_file).stdout), {"tonic": tonic, "mode": mode})

    def test_names_the_key_of_a_c_major_piece(self):
        self.assert_key(self.exercise(self.C_SCALE, self.C_TRIAD), 0, "major")

    def test_follows_a_piece_moved_up_six_semitones(self):
        self.assert_key(self.exercise(self.C_SCALE, self.C_TRIAD, shift=6), 6, "major")

    def test_names_the_key_of_an_a_minor_piece(self):
        self.assert_key(self.exercise(self.A_HARMONIC_MINOR, self.A_TRIAD), 9, "minor")

    def test_keeps_c_major_where_long_notes_on_g_would_make_a_plain_profile_match_say_g(self):
        song = self.song()
        self.assertGreater(self.profile_fit(song, 7), self.profile_fit(song, 0))
        self.assert_key(song, 0, "major")

    def test_names_c_major_for_a_performance_without_notes(self):
        self.assert_key({"version": 1, "duration": 0, "notes": [], "pedals": []}, 0, "major")

    def test_prints_one_line_of_json_with_the_tonic_and_the_mode_only(self):
        stdout = self.run_key(self.exercise(self.C_SCALE, self.C_TRIAD)).stdout
        self.assertEqual(len(stdout.splitlines()), 1)
        self.assertTrue(stdout.endswith("\n"))
        self.assertEqual(set(json.loads(stdout)), {"tonic", "mode"})


class BadInputTest(unittest.TestCase):
    def assert_bad_input(self, result: subprocess.CompletedProcess) -> None:
        self.assertEqual(result.returncode, BAD_INPUT_EXIT, result.stderr)
        self.assertTrue(result.stderr.strip())

    def test_score_rejects_a_performance_without_notes(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assert_bad_input(run_score({"version": 1, "duration": 0, "notes": [], "pedals": []}, Path(tmp)))

    def test_score_rejects_a_performance_the_transpose_moves_off_the_piano(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assert_bad_input(run_score(performance([(0, 1, 100, 0.6), (1, 1, 101, 0.6)]), Path(tmp), "--transpose", "20"))

    def test_mxl_rejects_a_file_that_is_not_a_zip(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "score.mxl"
            source.write_text("not a zip")
            self.assert_bad_input(run_script("mxl", source, Path(tmp) / "out.musicxml"))


if __name__ == "__main__":
    unittest.main()
