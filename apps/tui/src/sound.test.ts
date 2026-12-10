import { describe, expect, test } from 'bun:test';
import { CUES, playerCommand, toWav } from './sound.ts';

describe('retro sounds', () => {
  test.each(Object.entries(CUES))('%s renders a well-formed WAV', (_name, notes) => {
    const wav = Buffer.from(toWav(notes));
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(40)).toBe(wav.length - 44);
  });

  test('uses the player each system ships with', () => {
    expect(playerCommand('darwin', '/t/a.wav')).toEqual(['afplay', '/t/a.wav']);
    expect(playerCommand('win32', "C:\\o'k\\a.wav")?.at(-1)).toContain("o''k");
    expect(playerCommand('linux', '/t/a.wav', (name) => (name === 'aplay' ? '/usr/bin/aplay' : null))).toEqual(['aplay', '/t/a.wav']);
    expect(playerCommand('linux', '/t/a.wav', () => null)).toBeNull();
  });
});
