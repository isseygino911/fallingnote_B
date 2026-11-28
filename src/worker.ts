import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const WORKER_DIR = path.resolve(import.meta.dirname, '../worker');
/** make_score.py's exit code for a file it cannot read, which is the user's problem, not ours. */
const BAD_INPUT_EXIT = 2;
const STDERR_TAIL = 1500;
export const MINUTE = 60_000;
/** Half a minute is typical; the first run also downloads DuET's weights. */
const WORKER_TIMEOUT = 30 * MINUTE;

/**
 * Runs a program without a shell and resolves to what it printed; on failure the error carries the end of its stderr.
 * `missing` is the message when the program does not exist; exiting with code `unreadable` means the input file is bad, a 422.
 */
export async function runProgram(
  name: string,
  program: string,
  args: string[],
  { signal, timeout, missing, unreadable }: { signal: AbortSignal; timeout: number; missing: string; unreadable?: number },
): Promise<string> {
  try {
    const { stdout } = await execFileAsync(program, args, {
      maxBuffer: 64 * 1024 * 1024,
      // kills the process when the caller gives up, or when it is stuck and would hold the queue
      signal,
      timeout,
    });
    return stdout;
  } catch (err) {
    const { stderr, message, killed, code } = err as Error & { stderr?: string; killed?: boolean; code?: number | string };
    if (code === 'ENOENT') throw new Error(missing);
    if (code === unreadable) throw Object.assign(new Error('the file could not be read'), { status: 422 });
    // an overflowing output kills the process too, but that is a failure, not a timeout
    if (killed && !signal.aborted && code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new Error(`${name} timed out after ${timeout / MINUTE} minutes`);
    }
    throw new Error(`${name} failed: ${(stderr || message).trim().slice(-STDERR_TAIL)}`);
  }
}

/** Runs make_score.py; an unreadable input is a 422. */
export async function runWorker(args: string[], signal: AbortSignal): Promise<void> {
  const script = path.join(WORKER_DIR, 'make_score.py');
  await runProgram('make_score.py', 'uv', ['run', '--project', WORKER_DIR, 'python', script, ...args], {
    signal,
    timeout: WORKER_TIMEOUT,
    unreadable: BAD_INPUT_EXIT,
    missing: 'uv was not found; install it to run the Python worker',
  });
}
