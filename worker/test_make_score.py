"""Unit tests for the parts of make_score.py that do not need DuET to run."""
import contextlib
import io
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

import mido
import numpy as np
from duet.config import CORE_SECONDS

from make_score import count_windows, drop_chord_beams, finish_score, report_windows, timemap, write_midi

PEDAL = "<direction><direction-type><pedal type=\"start\"/></direction-type></direction>"
WORDS = "<direction><direction-type><words>dolce</words></direction-type></direction>"
KEY = "<key><fifths>-3</fifths></key>"


def score_xml(key: str = KEY) -> str:
    return (
        "<score-partwise><work><work-title>performance</work-title></work><part id=\"P1\">"
        f"<measure number=\"1\"><attributes><divisions>4</divisions>{key}</attributes>{PEDAL}{WORDS}</measure>"
        f"<measure number=\"2\">{PEDAL}</measure>"
        "</part></score-partwise>"
    )


class TimemapTest(unittest.TestCase):
    def test_takes_the_median_onset_of_each_score_position(self):
        quarters = [0, 0, 0, 1, 2.5]
        onsets = [0.5, 0.52, 0.9, 1.25, 2]
        self.assertEqual(timemap(quarters, onsets, [False] * 5), [[0, 0.52], [1, 1.25], [2.5, 2.0]])

    def test_sorts_by_score_position(self):
        self.assertEqual(timemap([2, 0, 1], [3, 1, 2], [False] * 3), [[0, 1.0], [1, 2.0], [2, 3.0]])

    def test_an_early_outlier_costs_only_itself(self):
        quarters = [0, 1, 2, 3, 4]
        onsets = [1, 90, 2, 3, 4]
        self.assertEqual(timemap(quarters, onsets, [False] * 5), [[0, 1.0], [2, 2.0], [3, 3.0], [4, 4.0]])

    def test_keeps_one_of_two_anchors_with_the_same_seconds(self):
        self.assertEqual([seconds for _, seconds in timemap([0, 1, 2], [1, 1, 2], [False] * 3)], [1.0, 2.0])

    def test_skips_grace_notes(self):
        quarters = [0, 1, 1, 2]
        onsets = [1, 1.8, 2, 3]
        self.assertEqual(timemap(quarters, onsets, [False, True, False, False]), [[0, 1.0], [1, 2.0], [2, 3.0]])

    def test_fails_with_fewer_than_two_anchors(self):
        for quarters, onsets, is_grace in (
            ([], [], []),
            ([0, 0], [1, 1.1], [False, False]),
            ([0, 1], [2, 1], [False, False]),
            ([0, 1], [1, 2], [False, True]),
        ):
            with self.subTest(quarters=quarters, onsets=onsets), self.assertRaises(SystemExit) as failure:
                timemap(quarters, onsets, is_grace)
            self.assertIn("time anchors", failure.exception.code)


class CountWindowsTest(unittest.TestCase):
    def test_counts_one_window_for_notes_within_the_first(self):
        self.assertEqual(count_windows(np.array([0.0, CORE_SECONDS / 2])), 1)

    def test_a_note_on_a_boundary_starts_the_next_window(self):
        self.assertEqual(count_windows(np.array([0.0, CORE_SECONDS])), 2)

    def test_skips_windows_no_note_starts_in(self):
        self.assertEqual(count_windows(np.array([0.0, 0.5, CORE_SECONDS * 3.5, CORE_SECONDS * 6.25])), 3)


class ReportWindowsTest(unittest.TestCase):
    def report(self, lines: list[str], total: int) -> list[str]:
        printed = io.StringIO()
        with contextlib.redirect_stdout(printed):
            report_windows(lines, lambda: total)
        return printed.getvalue().splitlines()

    def test_prints_the_share_of_windows_done_after_each(self):
        lines = ['{"index": 0, "new_notes": 12}\n', '{"index": 2, "new_notes": 3}\n', '{"index": 3, "new_notes": 7}\n']
        self.assertEqual(self.report(lines, 4), ["PROGRESS 0.25", "PROGRESS 0.5", "PROGRESS 0.75"])

    def test_ignores_lines_that_are_not_windows(self):
        lines = ["Fetching 4 files\n", '{"index": 0}\n', "Saved 12 note predictions to out\n"]
        self.assertEqual(self.report(lines, 1), ["PROGRESS 1.0"])

    def test_does_not_count_the_windows_before_duet_shows_one(self):
        def total() -> int:
            raise AssertionError("counted the windows of a file DuET did not read")

        report_windows(["DuET is loading\n"], total)


class WriteMidiTest(unittest.TestCase):
    def messages(self, notes: list[dict], transpose: int = 0) -> list[mido.Message]:
        with tempfile.TemporaryDirectory() as tmp:
            midi = Path(tmp) / "performance.mid"
            write_midi({"notes": notes, "pedals": []}, midi, transpose)
            return [m for m in mido.MidiFile(midi).tracks[0] if m.type in ("note_on", "note_off")]

    def test_a_note_too_short_for_a_tick_still_ends_after_it_starts(self):
        on, off = self.messages([{"t": 1, "d": 0.0001, "p": 60, "v": 0.8}])
        self.assertEqual((on.type, on.time), ("note_on", 960))
        self.assertEqual((off.type, off.time), ("note_off", 1))

    def test_shifts_every_note_by_the_transpose(self):
        on, off = self.messages([{"t": 1, "d": 0.5, "p": 60, "v": 0.8}], transpose=-5)
        self.assertEqual((on.note, off.note), (55, 55))

    def test_a_note_keeps_its_length(self):
        on, off = self.messages([{"t": 1, "d": 0.5, "p": 60, "v": 0.8}])
        self.assertEqual((on.type, on.time), ("note_on", 960))
        self.assertEqual((off.type, off.time), ("note_off", 480))


class FinishScoreTest(unittest.TestCase):
    def finish(self, xml: str, title: str) -> str:
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "duet.musicxml"
            out = Path(tmp) / "score.musicxml"
            source.write_text(xml)
            finish_score(source, out, title)
            return out.read_text()

    def test_sets_and_escapes_the_title(self):
        title = "Tom & Jerry <live> \"1\""
        finished = self.finish(score_xml(), title)
        self.assertIn("Tom &amp; Jerry &lt;live&gt;", finished)
        self.assertEqual(ET.fromstring(finished).findtext("work/work-title"), title)

    def test_removes_pedal_directions_and_keeps_the_others(self):
        root = ET.fromstring(self.finish(score_xml(), "Title"))
        self.assertEqual(root.findall(".//pedal"), [])
        self.assertEqual([d.findtext("direction-type/words") for d in root.iter("direction")], ["dolce"])
        self.assertEqual(root.findtext("part/measure/attributes/key/fifths"), "-3")

    def test_fails_when_the_first_measure_has_no_key(self):
        with self.assertRaises(SystemExit) as failure:
            self.finish(score_xml(key=""), "Title")
        self.assertIn("key signature", failure.exception.code)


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
