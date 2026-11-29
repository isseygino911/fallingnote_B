"""Transcribe a piano WAV to NotesFile JSON with Transkun.

Usage: transcribe.py <in.wav> <out.json>
"""
import json
import subprocess
import sys
import tempfile
import wave
from pathlib import Path

import pretty_midi
import torch

PITCH_MIN, PITCH_MAX = 21, 108
SUSTAIN_CC = 64
PEDAL_DOWN = 64


def run_transkun(wav: str, midi: str) -> None:
    """Transkun's `PROGRESS` lines go straight to our stdout; after a failure on mps they start again for the cpu."""
    base = [sys.executable, "-W", "ignore", str(Path(__file__).with_name("transkun_progress.py")), wav, midi]
    if torch.backends.mps.is_available():
        mps = subprocess.run([*base, "--device", "mps"], stderr=subprocess.PIPE, text=True)
        if mps.returncode == 0:
            return
        print(f"mps failed, falling back to cpu:\n{mps.stderr[-2000:]}", file=sys.stderr)
    subprocess.run(base, check=True)


def pedal_intervals(changes: list[tuple[float, int]], duration: float) -> list[dict[str, float]]:
    """Turns time-ordered sustain (time, value) events into held intervals; a pedal never released ends with the audio."""
    spans = []
    down_at = None
    for time, value in changes:
        if value >= PEDAL_DOWN:
            if down_at is None:
                down_at = time
        elif down_at is not None:
            spans.append((down_at, time))
            down_at = None
    if down_at is not None:
        spans.append((down_at, duration))
    pedals = ({"t": round(start, 4), "d": round(end - start, 4)} for start, end in spans)
    return [p for p in pedals if p["d"] > 0]


def main() -> None:
    wav, out = sys.argv[1], sys.argv[2]
    with wave.open(wav, "rb") as w:
        duration = w.getnframes() / w.getframerate()

    with tempfile.TemporaryDirectory() as tmp:
        midi = str(Path(tmp) / "out.mid")
        run_transkun(wav, midi)
        instruments = pretty_midi.PrettyMIDI(midi).instruments

    notes = sorted(
        (
            {
                "t": round(n.start, 4),
                "d": round(n.end - n.start, 4),
                "p": n.pitch,
                "v": round(n.velocity / 127, 4),
            }
            for i in instruments
            for n in i.notes
            if PITCH_MIN <= n.pitch <= PITCH_MAX
        ),
        key=lambda n: n["t"],
    )
    changes = sorted((c for i in instruments for c in i.control_changes if c.number == SUSTAIN_CC), key=lambda c: c.time)
    pedals = pedal_intervals([(c.time, c.value) for c in changes], duration)
    Path(out).write_text(json.dumps({"version": 1, "duration": round(duration, 3), "notes": notes, "pedals": pedals}))


if __name__ == "__main__":
    main()
