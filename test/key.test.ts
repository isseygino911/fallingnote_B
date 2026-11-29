import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keyName, noteName, pitchClassName, transposeKey } from '../shared/key.ts';

const PITCH_CLASS_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

test('transposeKey moves the tonic and keeps the mode', () => {
  assert.deepEqual(transposeKey({ tonic: 0, mode: 'major' }, 2), { tonic: 2, mode: 'major' });
  assert.deepEqual(transposeKey({ tonic: 9, mode: 'minor' }, 1), { tonic: 10, mode: 'minor' });
  assert.deepEqual(transposeKey({ tonic: 4, mode: 'minor' }, 0), { tonic: 4, mode: 'minor' });
});

test('transposeKey wraps the tonic modulo 12 in both directions', () => {
  assert.deepEqual(transposeKey({ tonic: 6, mode: 'major' }, -6), { tonic: 0, mode: 'major' });
  assert.deepEqual(transposeKey({ tonic: 0, mode: 'minor' }, -1), { tonic: 11, mode: 'minor' });
  assert.deepEqual(transposeKey({ tonic: 2, mode: 'major' }, -14), { tonic: 0, mode: 'major' });
  assert.deepEqual(transposeKey({ tonic: 10, mode: 'major' }, 5), { tonic: 3, mode: 'major' });
  assert.deepEqual(transposeKey({ tonic: 1, mode: 'minor' }, 24), { tonic: 1, mode: 'minor' });
});

test('pitchClassName uses the fixed spellings for pitch classes 0 to 11', () => {
  assert.deepEqual(
    PITCH_CLASS_NAMES.map((_, pc) => pitchClassName(pc)),
    PITCH_CLASS_NAMES,
  );
});

test('pitchClassName takes the pitch class modulo 12 in both directions', () => {
  assert.equal(pitchClassName(12), 'C');
  assert.equal(pitchClassName(13), 'C#');
  assert.equal(pitchClassName(60), 'C');
  assert.equal(pitchClassName(-1), 'B');
  assert.equal(pitchClassName(-12), 'C');
  assert.equal(pitchClassName(-14), 'Bb');
});

test('keyName uses the fixed pitch-class spellings for all twelve tonics', () => {
  assert.deepEqual(
    PITCH_CLASS_NAMES.map((_, tonic) => keyName({ tonic, mode: 'major' })),
    PITCH_CLASS_NAMES.map((name) => `${name} major`),
  );
});

test('keyName formats minor keys', () => {
  assert.equal(keyName({ tonic: 9, mode: 'minor' }), 'A minor');
  assert.equal(keyName({ tonic: 3, mode: 'minor' }), 'Eb minor');
});

test('noteName appends the octave, with MIDI 60 as C4', () => {
  assert.equal(noteName(60), 'C4');
  assert.equal(noteName(21), 'A0');
  assert.equal(noteName(108), 'C8');
  assert.equal(noteName(66), 'F#4');
  assert.equal(noteName(70), 'Bb4');
  assert.equal(noteName(59), 'B3');
});
