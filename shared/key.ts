import type { Key, Note } from './types.ts';

const NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

/** Krumhansl–Kessler key profiles, index 0 = tonic. */
const PROFILES = {
  major: [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88],
  minor: [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17],
} as const;

const mod12 = (n: number) => ((n % 12) + 12) % 12;

/** Name of a pitch class; any integer is taken mod 12, so 13 is "C#" and -1 is "B". */
export function pitchClassName(pc: number): string {
  return NAMES[mod12(pc)];
}

function correlation(a: readonly number[], b: readonly number[]): number {
  const mean = (x: readonly number[]) => x.reduce((s, v) => s + v, 0) / x.length;
  const ma = mean(a);
  const mb = mean(b);
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < a.length; i++) {
    num += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  return da && db ? num / Math.sqrt(da * db) : 0;
}

/** Krumhansl–Schmuckler: duration-weighted pitch-class histogram against the 24 key profiles. */
export function detectKey(notes: Note[]): Key {
  const histogram = new Array<number>(12).fill(0);
  for (const n of notes) histogram[mod12(n.p)] += n.d;

  let best: Key = { tonic: 0, mode: 'major' };
  let bestScore = 0;
  for (const mode of ['major', 'minor'] as const) {
    for (let tonic = 0; tonic < 12; tonic++) {
      const rotated = histogram.map((_, i) => histogram[(i + tonic) % 12]);
      const score = correlation(rotated, PROFILES[mode]);
      if (score > bestScore) {
        bestScore = score;
        best = { tonic, mode };
      }
    }
  }
  return best;
}

export function transposeKey(key: Key, semitones: number): Key {
  return { tonic: mod12(key.tonic + semitones), mode: key.mode };
}

export function keyName(key: Key): string {
  return `${pitchClassName(key.tonic)} ${key.mode}`;
}

/** MIDI 60 = "C4". */
export function noteName(pitch: number): string {
  return `${pitchClassName(pitch)}${Math.floor(pitch / 12) - 1}`;
}
