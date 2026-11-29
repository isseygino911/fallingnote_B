import type { MakeScore } from './sheets.ts';
import { MINUTE, progressLines, runWorkerScript } from './worker.ts';

/** make_score.py's exit code for a file it cannot read, which is the user's problem, not ours. */
const BAD_INPUT_EXIT = 2;
/** Measured: 2 s for three minutes of playing, 11 s for five busy ones, about a minute for twenty; the longest performance make_score.py takes, about half an hour, needs two minutes. */
const TIMEOUT = 5 * MINUTE;

/** Runs make_score.py, reporting the progress its `score` command prints; an unreadable input is a 422. */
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
