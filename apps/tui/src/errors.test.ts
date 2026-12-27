import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestRenderer } from '@opentui/core/testing';
import { BbsMediaError, BbsTextTooLongError, RepeaterError } from 'bbs-core';
import { CORE_MESSAGES, explain, isRefusal } from './errors.ts';
import { onCtrlC } from './full-screen.ts';
import { setLocale } from './i18n.ts';

afterEach(() => setLocale('en'));

describe('explain()', () => {
  test.each([
    [new Error('Timeout waiting for LIST (seq=3)'), 'did not answer in time', 'no ha respondido a tiempo'],
    [new Error('POST failed: RATE_LIMIT'), 'Too many requests', 'Vas demasiado rápido'],
    [new Error('POST failed: NEW_CODE'), '(NEW_CODE)', '(NEW_CODE)'],
    [new Error('Sin permiso de escritura en la sala.'), 'You cannot write in this room.', 'No tienes permiso'],
    [new Error('BLE Companion is not connected.'), 'The Companion is disconnected.', 'está desconectado'],
    [new BbsTextTooLongError(130, 128), '130 bytes', '130 bytes'],
    [new BbsMediaError('NOT_FOUND', 'x'), 'no longer on the BBS', 'ya no está'],
    [new RepeaterError('timeout'), 'the repeater did not answer', 'el repetidor no respondió'],
  ])('%s is said in both languages', (error, english, spanish) => {
    setLocale('en');
    expect(explain(error)).toContain(english);
    setLocale('es');
    expect(explain(error)).toContain(spanish);
  });

  test('the texts it recognises are still those of bbs-core', () => {
    const source = ['client.ts', 'gatt-bbs-transport.ts']
      .map((name) => readFileSync(join(import.meta.dir, '../../../packages/bbs-core', name), 'utf8')).join();
    expect(Object.keys(CORE_MESSAGES).filter((text) => !source.includes(`'${text}'`))).toEqual([]);
  });

  test('only an answer from the BBS is a refusal', () => {
    expect(isRefusal(new Error('LIST failed: BANNED'))).toBe(true);
    expect(isRefusal(new Error('LIST failed: RATE_LIMIT'))).toBe(false);
    expect(isRefusal(new Error('Timeout waiting for LIST (seq=3)'))).toBe(false);
  });
});

test('ctrl+c quits instead of killing the terminal under the app', async () => {
  const { renderer, mockInput } = await createTestRenderer({ width: 40, height: 10, exitOnCtrlC: false });
  let quits = 0;
  onCtrlC(renderer, () => quits++);
  await mockInput.typeText('c');
  expect(quits).toBe(0);
  mockInput.pressCtrlC();
  expect(quits).toBe(1);
  renderer.destroy();
});
