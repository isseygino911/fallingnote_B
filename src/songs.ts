import fs from 'node:fs';
import path from 'node:path';
import type { SongMeta } from '../shared/types.ts';

/** The transcription, in a song's directory once the song is ready. */
export const NOTES_FILE = 'notes.json';

const ID_PATTERN = /^[0-9a-f-]{36}$/;

export const isSongId = (id: string) => ID_PATTERN.test(id);

export type SongStore = ReturnType<typeof createSongStore>;

/** The songs on disk, one directory each under `<dataDir>/songs`; the only code that reads or writes a song's meta. */
export function createSongStore(dataDir: string) {
  const songsDir = path.join(dataDir, 'songs');
  fs.mkdirSync(songsDir, { recursive: true });

  const dir = (id: string) => path.join(songsDir, id);
  const metaPath = (id: string) => path.join(dir(id), 'meta.json');

  /** A song whose meta.json is missing or damaged does not exist as far as the API is concerned. */
  function read(id: string): SongMeta | undefined {
    if (!isSongId(id)) return undefined;
    try {
      const meta: SongMeta = JSON.parse(fs.readFileSync(metaPath(id), 'utf8'));
      return meta?.id === id && typeof meta.createdAt === 'string' ? meta : undefined;
    } catch {
      return undefined;
    }
  }

  /** Written beside meta.json and renamed over it, so a crash never leaves half a file. */
  function write(meta: SongMeta): void {
    const temp = `${metaPath(meta.id)}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(meta, null, 2));
    fs.renameSync(temp, metaPath(meta.id));
  }

  /** Read-modify-write in one synchronous step; a song deleted meanwhile stays deleted. */
  function update(id: string, change: (meta: SongMeta) => void): SongMeta | undefined {
    const meta = read(id);
    if (!meta) return undefined;
    change(meta);
    write(meta);
    return meta;
  }

  /** Newest first. */
  function list(): SongMeta[] {
    return fs
      .readdirSync(songsDir)
      .map(read)
      .filter((meta) => meta !== undefined)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  function remove(id: string): void {
    fs.rmSync(dir(id), { recursive: true, force: true });
  }

  return { dir, read, write, update, list, remove };
}
