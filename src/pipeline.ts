import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { MAIN_API_TIMEOUT } from './app.ts';
import type { MakeScore } from './app.ts';

const execFileAsync = promisify(execFile);
const WORKER_DIR = path.resolve(import.meta.dirname, '../worker');
const STDERR_TAIL = 1500;
const MINUTE = 60_000;
/** Half a minute is typical; the first run also downloads DuET's weights. */
const SCORE_TIMEOUT = 30 * MINUTE;

/** Runs make_score.py without a shell; on failure the error carries the end of its stderr. */
async function runWorker(args: string[], signal: AbortSignal): Promise<void> {
  const script = path.join(WORKER_DIR, 'make_score.py');
  try {
    await execFileAsync('uv', ['run', '--project', WORKER_DIR, 'python', script, ...args], {
      maxBuffer: 64 * 1024 * 1024,
      // kills the process when the sheet is deleted, or when it is stuck and would hold the queue
      signal,
      timeout: SCORE_TIMEOUT,
    });
  } catch (err) {
    const { stderr, message, killed } = err as Error & { stderr?: string; killed?: boolean };
    if (killed && !signal.aborted) throw new Error(`make_score.py timed out after ${SCORE_TIMEOUT / MINUTE} minutes`);
    throw new Error(`make_score.py failed: ${(stderr || message).trim().slice(-STDERR_TAIL)}`);
  }
}

export function createMakeScore(mainApi: string): MakeScore {
  async function fetchMain(route: string, signal: AbortSignal): Promise<Response> {
    // a main API that stalls must not hold the queue
    const res = await fetch(mainApi + route, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(MAIN_API_TIMEOUT)]),
    }).catch((err) => {
      throw new Error('the main API cannot be reached', { cause: err });
    });
    if (!res.ok) throw new Error(`the main API answered ${res.status} for ${route}`);
    return res;
  }

  return async (songId, dir, signal, transpose) => {
    const notesPath = path.join(dir, 'notes.json');
    try {
      const song = (await (await fetchMain(`/api/songs/${songId}`, signal)).json()) as { title: string };
      const notes = await fetchMain(`/api/songs/${songId}/notes`, signal);
      await fs.writeFile(notesPath, await notes.text());
      // the `=` form keeps a title that starts with a dash from being read as an option
      await runWorker([notesPath, dir, `--title=${song.title}`, `--transpose=${transpose}`], signal);
    } finally {
      await fs.rm(notesPath, { force: true });
    }
  };
}
