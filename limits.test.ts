/** The limits written in the screens are those of the protocol client: a Contract file cannot import them. */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { BIO_MAX, mailTextMax, postTextMax, ROOM_TEXT_MAX, WALL_TEXT_MAX } from './packages/bbs-core/protocol.ts';

const view = readFileSync(new URL('./app.contract', import.meta.url), 'utf8');
const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length;

/** A one-line numeric `fn` of the view, which is also a JavaScript expression. */
function viewFunction(name: string): (argument: string) => number {
  const match = new RegExp(`^fn ${name}\\((\\w+): string\\): number = (.+)$`, 'm').exec(view);
  if (!match) throw new Error(`app.contract has no fn ${name}`);
  const run = new Function('utf8Bytes', match[1]!, `return ${match[2]};`);
  return (argument) => run(utf8Bytes, argument) as number;
}

describe('screen limits', () => {
  test.each([
    ['wallDraft', WALL_TEXT_MAX],
    ['profileBio', BIO_MAX],
    ['roomDraft', ROOM_TEXT_MAX],
  ])('%s is counted and refused at the client limit', (field, max) => {
    const counted = [...view.matchAll(new RegExp(`ByteCount\\(used=utf8Bytes\\(${field}\\.trim\\(\\)\\), limit=(\\d+)\\)`, 'g'))];
    const refused = [...view.matchAll(new RegExp(`utf8Bytes\\(${field}\\.trim\\(\\)\\) (?:>|<=) (\\d+)`, 'g'))];
    expect(counted.length).toBeGreaterThan(0);
    expect(refused.length).toBeGreaterThan(0);
    for (const [, limit] of [...counted, ...refused]) expect(Number(limit)).toBe(max);
  });

  test('a board post has the limit of its board', () => {
    const postLimit = viewFunction('postLimit');
    for (const board of [1, 12, 255]) expect(postLimit(String(board))).toBe(postTextMax(board));
    expect(view).not.toMatch(/utf8Bytes\(draftMessage\.trim\(\)\)(?:, limit=| > )\d/);
  });

  test('a mail leaves room for its recipient', () => {
    const mailLimit = viewFunction('mailLimit');
    for (const to of ['', 'x', 'SysOp', 'EA3ZEP-PORTATIL1', 'ñññññ', 'x'.repeat(200)]) {
      expect(mailLimit(to)).toBe(mailTextMax(to));
    }
  });
});
