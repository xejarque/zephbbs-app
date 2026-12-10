import { describe, expect, test } from 'bun:test';
import { completion, matching, moveHighlight } from './suggestions.ts';

const options = ['SysOp', 'EA3ZEP', 'Anabel', 'Ana'];

describe('suggestions', () => {
  test('filters ignoring case, names starting with the text first', () => {
    expect(matching(options, 'a')).toEqual(['Anabel', 'Ana', 'EA3ZEP']);
  });

  test('an exact name wins over a longer one', () => {
    expect(completion({ options, highlighted: 0 }, 'ana')).toBe('Ana');
  });

  test('takes the highlighted match, and keeps the text when nothing matches', () => {
    const suggestions = { options, highlighted: 0 };
    moveHighlight(suggestions, '', 1);
    expect(completion(suggestions, '')).toBe('EA3ZEP');
    expect(completion(suggestions, 'nobody')).toBe('nobody');
  });
});
