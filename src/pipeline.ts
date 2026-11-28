import fs from 'node:fs/promises';
import path from 'node:path';
import { MAIN_API_TIMEOUT } from './app.ts';
import type { MakeScore } from './app.ts';
import { runWorker } from './worker.ts';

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
      await runWorker(['score', notesPath, dir, `--title=${song.title}`, `--transpose=${transpose}`], signal);
    } finally {
      await fs.rm(notesPath, { force: true });
    }
  };
}
