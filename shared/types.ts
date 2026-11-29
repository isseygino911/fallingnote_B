/** One transcribed note. Times in seconds from the start of the audio. */
export interface Note {
  /** start time */
  t: number;
  /** duration */
  d: number;
  /** MIDI pitch, 21 (A0) – 108 (C8) */
  p: number;
  /** velocity, 0–1 */
  v: number;
}

export interface NotesFile {
  version: 1;
  /** audio duration in seconds */
  duration: number;
  /** sorted by `t` ascending */
  notes: Note[];
  /** intervals during which the sustain (right) pedal is held, sorted by `t` */
  pedals: Pedal[];
}

/** One press of the sustain pedal. Times in seconds. */
export interface Pedal {
  /** time the pedal goes down */
  t: number;
  /** how long it is held */
  d: number;
}

export interface Key {
  /** pitch class of the tonic, 0 = C … 11 = B */
  tonic: number;
  mode: 'major' | 'minor';
}

export type SongStatus = 'queued' | 'downloading' | 'transcribing' | 'ready' | 'error';

export type SongSource =
  | { kind: 'youtube'; url: string }
  | { kind: 'upload'; filename: string };

export interface SongMeta {
  id: string;
  title: string;
  source: SongSource;
  status: SongStatus;
  /** how far the whole job is, 0–1; set while the song is being made */
  progress?: number;
  /** set when status is 'error' */
  error?: string;
  /** ISO timestamp */
  createdAt: string;
  /** seconds; set when ready */
  duration?: number;
  /** set when ready */
  detectedKey?: Key;
  /** user correction of the detected key */
  keyOverride?: Key;
  /** last transpose the user chose, in semitones (integer −6…6, never 0; absent means 0) */
  transpose?: number;
}
