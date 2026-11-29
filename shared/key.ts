import type { Key } from './types.ts';

const NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

const mod12 = (n: number) => ((n % 12) + 12) % 12;

/** Name of a pitch class; any integer is taken mod 12, so 13 is "C#" and -1 is "B". */
export function pitchClassName(pc: number): string {
  return NAMES[mod12(pc)];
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
