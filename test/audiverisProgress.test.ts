// audiverisProgress turns the lines Audiveris prints in batch mode into 0..1 progress of reading all sheets
// (convert scales that into its own 0–0.90 share). Each sheet has 20 steps, LOAD (0) to PAGE (19).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { audiverisProgress } from '../src/convert.ts';

const STEP_COUNT = 20;

const bookLine = (sheets: number) => `INFO  [book]  Book 560  | ${sheets} sheets in /tmp/score.pdf`;
const stepLine = (book: string, step: string) => `INFO  [${book}]  StepMonitoring 98   | ${step}`;

/** What audiverisProgress reports for the given lines. */
function reported(lines: string[]): number[] {
  const seen: number[] = [];
  const parse = audiverisProgress((progress) => seen.push(progress));
  for (const line of lines) parse(line);
  return seen;
}

test('a single picture, which names no sheet count, is one sheet of 20 steps', () => {
  const seen = reported([stepLine('book', 'LOAD'), stepLine('book', 'GRID'), stepLine('book', 'PAGE')]);

  assert.deepEqual(seen, [0, 3 / STEP_COUNT, 19 / STEP_COUNT]);
});

test('a numbered sheet of a one-sheet book counts from its own number', () => {
  assert.deepEqual(reported([bookLine(1), stepLine('book#1', 'GRID')]), [3 / STEP_COUNT]);
});

test('with several sheets each sheet fills its share of the whole', () => {
  const seen = reported([
    bookLine(4),
    stepLine('book#1', 'LOAD'),
    stepLine('book#1', 'PAGE'),
    stepLine('book#2', 'LOAD'),
    stepLine('book#2', 'GRID'),
    stepLine('book#4', 'PAGE'),
  ]);

  assert.deepEqual(seen, [0, 19 / STEP_COUNT / 4, 1 / 4, (1 + 3 / STEP_COUNT) / 4, (3 + 19 / STEP_COUNT) / 4]);
});

test('every step of every sheet reports a rising fraction below 1', () => {
  const steps = ['LOAD', 'BINARY', 'SCALE', 'GRID', 'HEADERS', 'STEM_SEEDS', 'BEAMS', 'LEDGERS', 'HEADS', 'STEMS',
    'REDUCTION', 'CUE_BEAMS', 'TEXTS', 'MEASURES', 'CHORDS', 'CURVES', 'SYMBOLS', 'LINKS', 'RHYTHMS', 'PAGE'];
  const lines = [bookLine(3), ...[1, 2, 3].flatMap((sheet) => steps.map((step) => stepLine(`book#${sheet}`, step)))];

  const seen = reported(lines);

  assert.equal(seen.length, 60);
  assert.equal(seen[0], 0);
  assert.ok(seen.every((progress, i) => progress < 1 && (i === 0 || progress > seen[i - 1])));
});

test('a sheet that skips its later steps lets the next sheet jump ahead', () => {
  const seen = reported([bookLine(4), stepLine('book#1', 'GRID'), stepLine('book#3', 'LOAD')]);

  assert.deepEqual(seen, [3 / STEP_COUNT / 4, 2 / 4]);
});

test('the sheet count line itself reports nothing', () => {
  assert.deepEqual(reported([bookLine(5)]), []);
});

test('unrelated lines and unknown steps are ignored', () => {
  const seen = reported([
    '',
    'INFO  [book]  Book 560  | starting',
    'WARN  [book#1]  something | went wrong',
    stepLine('book#1', 'NOT_A_STEP'),
    'StepMonitoring 98 | GRID',
    `${stepLine('book#1', 'GRID')} trailing`,
    '{"progress": 0.5}',
  ]);

  assert.deepEqual(seen, []);
});

test('the sheet count of a later book replaces the earlier one', () => {
  const seen = reported([bookLine(2), stepLine('book#2', 'LOAD'), bookLine(4), stepLine('book#2', 'LOAD')]);

  assert.deepEqual(seen, [1 / 2, 1 / 4]);
});
