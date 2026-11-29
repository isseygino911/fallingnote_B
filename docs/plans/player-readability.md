# Player sheets: clean up how notes are written

## Context
The user reports that some notes on song sheets "came out weird", and sent five screenshots from Wonderful U. Timing and bars are fine; the user does not want them changed. Measured on Wonderful U (`backend/data/{songs,sheets}/d751f456…`):
- 98% of note starts are exactly on the eighth grid, so placement is fine.
- The trouble is how lengths, voices and accidentals are written.

| Screenshot symptom | Cause (verified) |
|---|---|
| Notes with 3–4 flags, eighth + 32nd ties, dotted 32nd rests (#2, #3, #5) | `written_ends` rounds ends to `step` = ¼ beat. With an eighth-note beat (Wonderful U, about 0.31 s) that is a **32nd grid**. Pianists let go 40–80 ms late: 38% of notes end 1/16–1/8 q past an eighth, and each one gets a 32nd tail. In total, 24% of all symbols are 32nds. |
| Stub beams, rests inside chords, up to 7 voices (#4) | Overlapping notes in a staff go to `makeVoices`, which gives each overlap its own voice. 25% of notes overlap the next one (median 40 ms, ordinary legato and pedal). The legato tolerance is `step`, which here is a 32nd (about 80 ms). |
| ♯ and ♭ mixed in one chord (#6) | `piano_score` estimates **one** key for the whole song (C major, correct for bars 1–96). The song modulates around bar 97, to F minor and then D♭ major. Its notes are still spelled from C major's fixed set (C♯ E♭ F♯ G♯ B♭), which gives 14 chords that mix sharps and flats. |

A scratch test that only made the end grid a 16th cut 32nds from 23.9% to 1.1%, ties from 236 to 144 and double dots from 102 to 13. The pictures are in `~/Desktop/sheet-compare/player/WonderfulU_p1_*`.

## Changes, in `backend/worker/make_score.py`, player path only
The `midi` path and `piano_score`'s behaviour for MIDI uploads stay the same.

1. **Note ends never finer than a 16th**
   - In `player_score`, pass `written_ends` a `step` worth a 16th note in quarters, whatever the beat level (tatums per 16th = `TATUMS / 4 / beat_quarters`, kept whole).
   - Compound meter (`step` 4) and quarter-beat pieces (`step` 6) already are 16ths. Only fast eighth-beat pieces change.
   - The finer grid stays only for notes whose start is itself off the 16th grid, through the existing `finer` term.
2. **Slightly late ends snap back**
   - In `written_ends`, an end that falls just past a stronger point (an eighth, or a beat) snaps back onto it. "Just past" means within about 90 ms, converted to tatums from the local beat.
   - This removes the "16th tail + 16th rest" pairs.
3. **Legato in real time**
   - A note counts as reaching the next onset when it ends up to about 120 ms after that onset, not only within one `step`.
   - The milliseconds are converted with the local beat length that `player_score` already has.
4. **At most two voices per staff**
   - Before the notes go to `piano_score`, the player path makes each staff fit in two lines: notes held across later onsets (pedal tones, a sustained melody) and moving notes.
   - Any further overlap is cut at the next onset in that staff.
   - Chord notes struck together still end together, as `written_ends` already does.
5. **Key changes from the notes**
   - Estimate the key over windows of about 8 bars with `estimated_key`, which is already used.
   - Change key only when a new key holds for at least 8 bars and fits better than the current key by a margin. That stops one chromatic bar from flipping the signature.
   - Pass the result as `keys` to `piano_score`. `key_changes` already moves a change to the bar line, and `staff`/`spellings` already spell each note in the key in force.
   - For Wonderful U this means C major, then F minor or A♭ major, then D♭ major.

Constants get named with a comment, in the style of the file (`LEGATO`, `RUN_*`, and so on).

## Team (one owner per file)
| Name | Role | Model | Owns |
|---|---|---|---|
| `read-tester` | qa-test | Sonnet | `backend/worker/test_player_score.py` |
| `read-builder` | team-builder | Fable 5.2 | `backend/worker/make_score.py` |
| `read-reviewer` | code-review, read-only, after the build | Sonnet | — |

Tests to add (black-box, through `player_score`, in the existing style):
- An eighth-beat legato line, each note held 60 ms into the next, is written as plain eighths: one voice, no 32nds, no rests.
- A note let go 60 ms after a beat is written ending on the beat.
- A held bass with a moving arpeggio over it gives at most 2 voices in the staff.
- A piece in C that moves up to D♭ halfway has a C major and then a D♭ major key signature, with no sharps in the D♭ section.
- One chromatic bar does not change the key.

## Branch
Work on a new branch `player-readability` off the current `sheet-list` branch in `backend/`. That is where the dev server is now; the branch keeps the sheet-list commits.

## Verification
- Run `npm run test:worker`, `npm test` and `npm run typecheck` in `backend/`. I re-run them myself.
- **Accuracy gate:** `uv run --project worker python worker/bench_player_score.py`, with and without `--holdout`:
  - note ≥ 96.61% and bar ≥ 80.96%, since note starts don't change;
  - the length metric is reported, and a drop of more than 1 point must be explained.
- `--songs`: struck sync stays at 98% or more, with 0 Verovio errors and 0 moved notes.
- **Readability numbers:** re-make Wonderful U and the 8 earlier real songs (`$CLAUDE_JOB_DIR/tmp/builder5/songs`) and compare with now. Count the share of 32nds and shorter, rests per note, ties, double dots, the most voices per staff, and chords that mix ♯ and ♭. Targets for Wonderful U:
  - 32nds 2% or less;
  - 2 voices per staff at most;
  - 0 chords mixing ♯ and ♭;
  - rests per note well below today's 0.46.
- **Look:** render Wonderful U pages 1 and 6 (the bars from the screenshots, and the key change near bar 97) next to today's into `~/Desktop/sheet-compare/player/` for the user, and look at them myself before reporting.
- No commit until the user asks.
