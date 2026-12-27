import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type Cue = 'dial' | 'handshake' | 'loading' | 'connect' | 'noCarrier' | 'success' | 'error';

/** A square-wave note; two frequencies are mixed like a phone's touch tones, 0 is silence. */
type Note = readonly [ms: number, hz: number, secondHz?: number];

const SAMPLE_RATE = 22050;
const VOLUME = 22;
const SILENCE = 128;

export const CUES: Record<Cue, Note[]> = {
  // Touch-tone dialling.
  dial: [[90, 697, 1209], [50, 0], [90, 770, 1336], [50, 0], [90, 852, 1477], [50, 0], [90, 941, 1336]],
  // Two modems feeling each other out while we wait for an answer.
  handshake: [[260, 2100], [60, 0], [40, 1270], [40, 2225], [40, 1070], [40, 2025], [40, 1270], [40, 2225], [120, 1800, 600], [50, 0], [30, 2400, 1200], [30, 980], [30, 2400, 1750], [30, 1180], [30, 2100, 1300], [30, 900]],
  // A short data chirp for loading screens.
  loading: [[35, 1270], [35, 2225], [35, 1070], [35, 2025], [25, 0], [35, 1750, 900], [35, 2400]],
  // Modem handshake: answer tone, warble and a rising "you're in".
  connect: [[220, 2100], [40, 0], [60, 1200], [60, 2400], [60, 1200], [60, 2400], [60, 1800], [40, 0], [80, 523], [80, 659], [80, 784], [160, 1047]],
  // Busy line.
  noCarrier: [[180, 480, 620], [120, 0], [180, 480, 620], [120, 0], [300, 220]],
  success: [[70, 988], [180, 1319]],
  error: [[120, 220], [60, 0], [220, 165]],
};

const square = (hz: number, sample: number): number => (Math.floor((sample * hz * 2) / SAMPLE_RATE) % 2 === 0 ? 1 : -1);

/** Renders notes as an 8-bit mono WAV file. */
export function toWav(notes: Note[]): Uint8Array {
  const samples: number[] = [];
  for (const [ms, hz, secondHz] of notes) {
    const length = Math.round((ms / 1000) * SAMPLE_RATE);
    for (let i = 0; i < length; i++) {
      const wave = hz === 0 ? 0 : secondHz ? (square(hz, i) + square(secondHz, i)) / 2 : square(hz, i);
      samples.push(SILENCE + Math.round(wave * VOLUME));
    }
  }
  const wav = Buffer.alloc(44 + samples.length);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + samples.length, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(SAMPLE_RATE, 24);
  wav.writeUInt32LE(SAMPLE_RATE, 28); // bytes per second
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples.length, 40);
  wav.set(samples, 44);
  return wav;
}

/** The command that plays a WAV file with what each system ships with, or null if there is none. */
export function playerCommand(platform: NodeJS.Platform, path: string, which = Bun.which): string[] | null {
  if (platform === 'darwin') return ['afplay', path];
  if (platform === 'win32') {
    const quoted = path.replaceAll("'", "''");
    return ['powershell', '-NoProfile', '-Command', `(New-Object Media.SoundPlayer '${quoted}').PlaySync()`];
  }
  const player = ['paplay', 'aplay'].find((name) => which(name));
  return player ? [player, path] : null;
}

let enabled = false;
const files = new Map<Cue, string>();
let folder: string | undefined;

/** Sounds are off until the real app turns them on, so tests stay silent. */
export function enableSound(on: boolean): void {
  enabled = on;
}

/** Private to this run: in a shared temp folder, a known name could be someone else's link. */
function soundFolder(): string {
  if (!folder) {
    const created = mkdtempSync(join(tmpdir(), 'zephbbs-'));
    process.once('exit', () => rmSync(created, { recursive: true, force: true }));
    folder = created;
  }
  return folder;
}

export function fileFor(cue: Cue): string {
  let path = files.get(cue);
  if (!path) {
    path = join(soundFolder(), `${cue}.wav`);
    writeFileSync(path, toWav(CUES[cue]));
    files.set(cue, path);
  }
  return path;
}

/** Repeats a cue until the returned function is called; for waits of unknown length. */
export function keepPlaying(cue: Cue, everyMs: number, delayMs = 0): () => void {
  let timer: ReturnType<typeof setTimeout>;
  const schedule = (ms: number): void => {
    timer = setTimeout(() => {
      play(cue);
      schedule(everyMs);
    }, ms);
    timer.unref?.();
  };
  schedule(delayMs);
  return () => clearTimeout(timer);
}

/** Plays a cue in the background. Sound is decoration: a failure never reaches the user. */
export function play(cue: Cue): void {
  if (!enabled) return;
  try {
    const command = playerCommand(process.platform, fileFor(cue));
    if (command) Bun.spawn(command, { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }).unref();
  } catch {
    // No player or no writable temp directory: stay quiet.
  }
}
