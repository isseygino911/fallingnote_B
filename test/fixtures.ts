import type { Note, Pedal } from '../shared/types.ts';

/** Plays the given [pitch, duration] pairs one after another. */
export function melody(pairs: [number, number][]): Note[] {
  let t = 0;
  return pairs.map(([p, d]) => {
    const note = { t, d, p, v: 0.8 };
    t += d;
    return note;
  });
}

export function shiftPitches(notes: Note[], semitones: number): Note[] {
  return notes.map((note) => ({ ...note, p: note.p + semitones }));
}

/** C major scale with the tonic triad held long. */
export const C_MAJOR_PIECE: Note[] = melody([
  [60, 0.5], [62, 0.5], [64, 0.5], [65, 0.5], [67, 0.5], [69, 0.5], [71, 0.5],
  [60, 4], [64, 2], [67, 3],
]);

/** A harmonic minor scale (G# leading tone) with long A, C and E. */
export const A_MINOR_PIECE: Note[] = melody([
  [57, 0.5], [59, 0.5], [60, 0.5], [62, 0.5], [64, 0.5], [65, 0.5], [68, 0.5],
  [57, 4], [60, 2.5], [64, 3],
]);

/** Three presses of the sustain pedal, sorted by `t`, with fractional times. */
export const SAMPLE_PEDALS: Pedal[] = [
  { t: 0.25, d: 3.125 },
  { t: 3.5, d: 4 },
  { t: 9.75, d: 2.5 },
];
