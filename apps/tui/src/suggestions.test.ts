import { describe, expect, test } from 'bun:test';
import { CLI_COMMANDS } from './cli-reference.ts';
import { accepted, completion, matching, moveHighlight } from './suggestions.ts';

const options = ['SysOp', 'EA3ZEP', 'Anabel', 'Ana'];
const untouched = { options, highlighted: -1 };

describe('suggestions', () => {
  test('filters ignoring case, names starting with the text first', () => {
    expect(matching(options, 'a')).toEqual(['Anabel', 'Ana', 'EA3ZEP']);
  });

  test('tab completes: an exact name wins over a longer one, else the first match', () => {
    expect(completion(untouched, 'ana')).toBe('Ana');
    expect(completion(untouched, 'an')).toBe('Anabel');
    expect(completion(untouched, 'nobody')).toBe('nobody');
  });

  test('enter keeps what was typed until the arrows choose something', () => {
    expect(accepted({ options: ['bobby'], highlighted: -1 }, 'bob')).toBe('bob');
    const commands = { options: CLI_COMMANDS.map((c) => c.command), highlighted: -1 };
    for (const typed of ['', 'boot', 'clear', 'log', 'repeat']) expect(accepted(commands, typed)).toBe(typed);
  });

  test('down chooses the first match and up returns to the typed text', () => {
    const suggestions = { options, highlighted: -1 };
    moveHighlight(suggestions, 'a', 1);
    expect(accepted(suggestions, 'a')).toBe('Anabel');
    moveHighlight(suggestions, 'a', -1);
    expect(accepted(suggestions, 'a')).toBe('a');
  });

  test('nothing is chosen while the names are on their way', () => {
    const suggestions = { options: null as string[] | null, highlighted: -1 };
    moveHighlight(suggestions, 'bob', 1);
    suggestions.options = ['bobby'];
    expect(accepted(suggestions, 'bob')).toBe('bob');
  });
});
