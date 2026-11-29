import type { MakeScore } from './sheets.ts';
import { MINUTE, progressLines, runWorkerScript } from './worker.ts';

/** make_score.py's exit code for a file it cannot read, which is the user's problem, not ours. */
const BAD_INPUT_EXIT = 2;
/** Half a minute is typical; the first run also downloads DuET's weights. */
const TIMEOUT = 30 * MINUTE;

/** Runs make_score.py, reporting the progress its `score` and `midi` commands print; an unreadable input is a 422. */
export async function runMakeScore(args: string[], signal: AbortSignal, onProgress?: (progress: number) => void): Promise<void> {
  await runWorkerScript('make_score.py', args, {
    signal,
    timeout: TIMEOUT,
    unreadable: BAD_INPUT_EXIT,
    onLine: onProgress && progressLines(onProgress),
  });
}

export const makeScore: MakeScore = ({ dir, notesPath, title, transpose }, signal, onProgress) =>
  // the `=` form keeps a title that starts with a dash from being read as an option
  runMakeScore(['score', notesPath, dir, `--title=${title}`, `--transpose=${transpose}`], signal, onProgress);
