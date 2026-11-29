// runProgram's `onLine` and the PROGRESS line parser. Real child processes: `process.execPath -e <script>`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { progressLines, runProgram } from '../src/worker.ts';

const TIMEOUT_MS = 10_000;

/** Runs a node script that prints `lines` (one console.log each); returns what onLine saw and what resolved. */
async function runPrinting(lines: string[], onLine?: (line: string) => void) {
  const script = `for (const line of ${JSON.stringify(lines)}) console.log(line);`;
  return runProgram('node', process.execPath, ['-e', script], {
    signal: new AbortController().signal,
    timeout: TIMEOUT_MS,
    onLine,
  });
}

/** What `progressLines` reports for each of the given lines. */
function reported(lines: string[]): number[] {
  const seen: number[] = [];
  const parse = progressLines((fraction) => seen.push(fraction));
  for (const line of lines) parse(line);
  return seen;
}

test('onLine is called once per stdout line, without the newline, in order', async () => {
  const seen: string[] = [];

  await runPrinting(['first', 'second line', '', 'last'], (line) => seen.push(line));

  assert.deepEqual(seen, ['first', 'second line', '', 'last']);
});

test('onLine sees a line while the program is still running', async () => {
  const seen: string[] = [];
  const script = "console.log('early'); setTimeout(() => console.log('late'), 300);";
  const running = runProgram('node', process.execPath, ['-e', script], {
    signal: new AbortController().signal,
    timeout: TIMEOUT_MS,
    onLine: (line) => seen.push(line),
  });

  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(seen, ['early']);
  await running;
  assert.deepEqual(seen, ['early', 'late']);
});

test('runProgram still resolves to all of stdout when onLine is given', async () => {
  const stdout = await runPrinting(['a', 'b'], () => {});

  assert.equal(stdout, 'a\nb\n');
});

test('runProgram still resolves to all of stdout when onLine throws', async () => {
  let calls = 0;

  const stdout = await runPrinting(['a', 'b', 'c'], () => {
    calls += 1;
    throw new Error('the handler broke');
  });

  assert.equal(stdout, 'a\nb\nc\n');
  assert.ok(calls >= 1);
});

test('runProgram without onLine behaves as before', async () => {
  assert.equal(await runPrinting(['a', 'b']), 'a\nb\n');
});

test('runProgram still rejects with the end of stderr when the program fails and onLine is given', async () => {
  const seen: string[] = [];

  await assert.rejects(
    runProgram('node', process.execPath, ['-e', "console.log('partial'); console.error('it broke'); process.exit(3)"], {
      signal: new AbortController().signal,
      timeout: TIMEOUT_MS,
      onLine: (line) => seen.push(line),
    }),
    /node failed: it broke/,
  );
  assert.deepEqual(seen, ['partial']);
});

test('progressLines reports the number of a PROGRESS line', () => {
  assert.deepEqual(reported(['PROGRESS 0', 'PROGRESS 0.25', 'PROGRESS 1']), [0, 0.25, 1]);
});

test('progressLines clamps the number to 0..1', () => {
  assert.deepEqual(reported(['PROGRESS 1.5', 'PROGRESS -0.2']), [1, 0]);
});

test('progressLines ignores every other line', () => {
  assert.deepEqual(
    reported(['', 'hello', 'progress 0.5', 'PROGRESS', 'PROGRESS abc', 'PROGRESS 0.5 extra', 'PROGRESSX 0.5', ' PROGRESS 0.5', '{"window": 3}']),
    [],
  );
});

test('progressLines works as the onLine of a real run', async () => {
  const seen: number[] = [];

  await runPrinting(['downloading', 'PROGRESS 0.1', 'noise', 'PROGRESS 0.6'], progressLines((fraction) => seen.push(fraction)));

  assert.deepEqual(seen, [0.1, 0.6]);
});
