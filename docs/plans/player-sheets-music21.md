# Player sheets without DuET (music21 + rule-based beat tracking)

Goal (user, 2026-11-29): replace DuET with music21 for player sheets and keep
accuracy at 98%+ overall. Build teammate on Fable 5.2.

## Why music21 alone failed
Transcribed notes are in seconds with rubato. Snapped to a fixed 120 bpm grid
(Van Gogh test) music21 gave 16 unreadable pages vs DuET's 7. The missing
stage is beat finding. No new dependency: numpy only (already a dependency).

## Pipeline — `player_score(notes_file, transpose) -> (music21 Score, timemap)`
1. Notes (t, d, p, v) shifted by `transpose`; out-of-range pitches dropped.
2. Onsets within ~35 ms grouped into events (a chord gets one position).
3. Beat tracking: onset-strength signal → tempo by autocorrelation with a
   prior near 0.5 s → dynamic-programming beat tracker (Ellis 2007), with
   local tempo refinement so rubato and drift are followed.
4. Meter and downbeat: 2, 3 or 4 beats a bar (and compound 6/8), and the bar
   phase, from bass onsets, chord density and harmonic change on beats.
5. Quantise each event inside its beat to a 1/4 or 1/3 beat grid (chosen per
   beat); lengths snapped to readable values, legato ends pulled to the next
   onset in the same staff.
6. Score: same staff/key/spelling/measure code as the `midi` path (shared,
   not copied). Score quarter 0 is the first downbeat at or before the first note.
7. Timemap: one anchor [quarter, seconds] per tracked beat — strictly increasing.

DuET stays callable until the gate passes. Then `score` switches to
`player_score` and DuET (code, dependency, docs/comments) is removed.

## Accuracy (the gate)
Benchmark `worker/bench_player_score.py`:
- Ground truth: real piano scores (music21 corpus: Bach BWV 846, Joplin Maple
  Leaf Rag, Clara Schumann polonaise, Chopin mazurka, + more) and the user's
  example piano.mid. Each rendered as performances in seconds: steady,
  drifting (±10%), rubato (±15% + phrase-end ritardando), onset jitter
  10–20 ms, chord spread, articulation 50–100% of written length. Seeded.
- **Note accuracy** = ground-truth notes found in the output with the same
  pitch at the same score position, after one global alignment
  (shift, and scale ∈ {½, 1, 2}). Note-weighted over all renditions.
  Also reported: bar-position accuracy (meter/downbeat), length accuracy,
  and DuET on the same performances as a baseline.
- Real songs (data/songs, 7 player songs, no ground truth):
  round trip — every note's score position mapped through the timemap lands
  within 50 ms of its recorded onset; all pitches kept; readability proxies
  (share of notes on 16th/8th-triplet grid or coarser, ties, page count)
  vs DuET's existing sheets; zero Verovio errors.

Gate: note accuracy ≥ 98% overall, round trip ≥ 98% on real songs, Verovio
clean, pages readable on visual check (rendered PNGs side by side with DuET).

## DuET baseline (bench, 21 performances of 7 pieces)
note 89.4% · precision 90.4% · bar 72.4% · length 83.3%.
Weak spots: meter/downbeat (cpebach_h186 0% bar, dichterliebe 2/4 0% bar),
mazurka with drift/rubato 73%. Real songs round trip: 98.7–100%, except
1986f6b0 (Interstellar) 67.8%. Gate settled: note ≥ 98% overall, bar ≥ DuET,
length info only, real-song round trip ≥ 98% per song.

## Progress log
- Round 1 (beat-builder): gate set 96.07% note (DuET 89.42%), bar 80.4%
  (DuET 72.4%), real-song round trip 99.3–100% on all 7, 0 Verovio errors.
  Ellis DP was dropped (58%); Viterbi over chords (place, tempo, lateness).
- Hold-out (never tuned on: polonaise op1n2, op1n4, Mozart K.545 expo):
  note 97.89% vs DuET 94.14%; bar 97.89% vs 94.14%; meter right on all 9.

- Round 2a: count-based placement as a pass after the Viterbi → 95.59%,
  reverted (straight line across a beat discards ritardando bending).
  beat-builder ran out of context; handed to beat-builder-2.
- Open for round 2b: (1) per-beat grid choice inside the Viterbi state,
  (2) fast runs (IOI < ~70 ms) out of tempo tracking, (3) slower beat level
  above ~130 bpm (`beats_per_pulse` prior vs fast-note halving rule),
  (4) readability: tuplets per real song far above DuET (ABBA 94 vs 0,
  Van Gogh 36 vs 2; Van Gogh 298 bars vs 53). Builder scratch tools:
  $CLAUDE_JOB_DIR/tmp/builder/ (quick.py, diag3.py, missed.py, songs.py, sigs.py).

- Round 2b (beat-builder-2): 96.40% note, bar 80.69%, hold-out 97.82%,
  resync (info) 97.10%. Kept: per-beat family in Viterbi state, lone-triplet
  rule, halved pieces written at true values. Oracle: perfect tempo → ~97%.
  Lead decision: gate stays strict (no switch to resync).
- Round 3 (beat-builder-3): irregular tuplets (5/7/13 ornament runs, ~24
  notes per CPE rendition), second metrical level / slip resync, EM tempo
  re-estimation in ritardandi, then compound meter for triplet-run songs.
  Tools: $CLAUDE_JOB_DIR/tmp/builder2/ (both.sh, oracle.py, slips.py, ...).

- 2026-11-29 user decision: stop accuracy work at the current score
  (~96.4% note, DuET 89.4%) and finish: real-song readability, switch
  `score` to player_score, remove DuET (code, dependency, comments), tests,
  review, gate.

- Round 3 (beat-builder-3): kept irregular tuplets → 96.62% note, bar
  80.85%, hold-out 97.82%. Slip resync (96.99%, bar 79.64%) reverted:
  validated on one rendition only. Voilà 12/8 found (COMPOUND_SHARE 0.35:
  465 → 0 tuplet notes) but breaks a triplet test → needs a rule on RUNS of
  triplet beats. Scratch: $CLAUDE_JOB_DIR/tmp/builder3/ (ms_handoff.py = state).
- Playback bug (user, Voilà): DuET timemap +2 quarters vs Verovio qstamps
  (pickup measure 0 counted wrong). Fixed by the switch; verify qstamps vs
  anchors on every song after it.
- Next: beat-builder-4 = readability (narrow scope), then beat-builder-5 =
  `score` switch + DuET removal.

- Verovio sync fix (beat-builder-5): odd lengths split by `cuts()`, music21's
  makeNotation replaced by explicit steps, written with makeNotation=False.
  Verovio sync (played notes within 50 ms): 99.2–100% on all 8 songs (ABBA was
  11%). New tie-aware bench reader: note 96.61%, bar 80.96%, hold-out 97.68%
  (old reader miscounted ties; DuET baseline used the old reader).

## Team (one owner per file)
| Name | Role | Model | Owns |
|---|---|---|---|
| beat-builder | team-builder | Fable 5.2 | worker/make_score.py |
| beat-bench | team-builder (bench) | Sonnet | worker/bench_player_score.py |
| beat-tester | qa-test | Sonnet | worker/test_player_score.py (later test_make_score.py) |
| beat-reviewer | code-review | Sonnet | — (after gate) |

## Status
- [x] bench + DuET baseline
- [x] player_score v1 → bench
- [~] iterate to ≥ 98% — stopped at 96.62% by user decision (hold-out 97.82%)
- [x] readability (Voilà 12/8, Van Gogh/Runaway 4/4, ABBA runs)
- [x] switch `score`, remove DuET, update tests/comments, README
- [x] review (beat-reviewer)
- [ ] fix: unnotatable lengths → Verovio drift (ABBA 11% sync), negative first
      anchor, runtime cap for long songs; then full gate + Verovio sync check
