import { afterEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BASE_HINTS } from './app.ts';
import { DEFAULT_LOCALE, detectLocale, parseLocale, setLocale, spanishKeys, t } from './i18n.ts';
import { MENU_VIEW, VIEWS } from './views.ts';

afterEach(() => setLocale('en'));

describe('t()', () => {
  test('returns English as-is and interpolates params', () => {
    setLocale('en');
    expect(t('Talking to {name}.', { name: 'Zeph' })).toBe('Talking to Zeph.');
  });

  test('translates to Spanish and interpolates params', () => {
    setLocale('es');
    expect(t('Talking to {name}.', { name: 'Zeph' })).toBe('Hablando con Zeph.');
    expect(t('boards')).toBe('tablones');
  });

  test('falls back to the English text when a translation is missing', () => {
    setLocale('es');
    expect(t('some untranslated text')).toBe('some untranslated text');
  });

  test('leaves unknown placeholders untouched', () => {
    setLocale('en');
    expect(t('Talking to {name}.', {})).toBe('Talking to {name}.');
  });
});

describe('parseLocale()', () => {
  test.each([
    ['es_ES.UTF-8', 'es'],
    ['es-ES', 'es'],
    ['es', 'es'],
    ['ca_ES.UTF-8', 'es'],
    ['en_US.UTF-8', 'en'],
    ['fr_FR', 'en'],
    ['C.UTF-8', null],
    ['C', null],
    ['POSIX', null],
    ['', null],
    [undefined, null],
  ])('%s -> %s', (raw, expected) => {
    expect(parseLocale(raw)).toBe(expected as 'es' | 'en' | null);
  });
});

describe('detectLocale()', () => {
  test('the --lang flag wins over everything', () => {
    expect(detectLocale({ flag: 'en', env: { LANG: 'es_ES.UTF-8' } })).toBe('en');
  });

  test('ZEPHBBS_LANG beats the standard variables', () => {
    expect(detectLocale({ env: { ZEPHBBS_LANG: 'en', LANG: 'es_ES.UTF-8' } })).toBe('en');
  });

  test('LC_ALL beats LANG, as in POSIX', () => {
    expect(detectLocale({ env: { LC_ALL: 'es_ES.UTF-8', LANG: 'en_US.UTF-8' } })).toBe('es');
  });

  test('a generic C locale defers to the OS preference', () => {
    expect(detectLocale({ env: { LANG: 'C.UTF-8' }, system: () => 'es-ES' })).toBe('es');
    expect(detectLocale({ env: { LANG: 'C.UTF-8' }, system: () => 'en-GB' })).toBe('en');
  });

  test('defaults to Spanish when nothing can be detected', () => {
    expect(DEFAULT_LOCALE).toBe('es');
    expect(detectLocale({ env: {} })).toBe('es');
    expect(detectLocale({ env: {}, system: () => undefined })).toBe('es');
  });
});

describe('translation coverage', () => {
  function literalKeys(): string[] {
    const dir = import.meta.dir;
    const keys: string[] = [];
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.includes('.test.') && f !== 'i18n.ts')) {
      const source = readFileSync(join(dir, file), 'utf8');
      for (const m of source.matchAll(/\bt\(\s*'((?:[^'\\]|\\.)*)'/g)) keys.push(m[1]!.replaceAll("\\'", "'"));
    }
    return keys;
  }

  function declaredKeys(): string[] {
    const views = [...VIEWS, MENU_VIEW];
    return [
      ...views.flatMap((v) => [v.name, v.description, ...v.columns.map((c) => c.title)]),
      ...views.flatMap((v) => (v.actions ?? []).flatMap((a) => [a.label, ...a.prompts])),
      ...BASE_HINTS.map(([, label]) => label),
      'all',
      'chess',
      'checkers',
      'active',
      'white',
      'black',
      'draw',
      'connected',
      'connecting',
      'disconnected',
    ];
  }

  test('every string passed to t() or declared as a key has a Spanish translation', () => {
    const known = new Set(spanishKeys());
    const missing = [...new Set([...literalKeys(), ...declaredKeys()])].filter((k) => k && !known.has(k));
    expect(missing).toEqual([]);
  });

  test('no Spanish entry is orphaned (typo guard)', () => {
    const used = new Set([...literalKeys(), ...declaredKeys()]);
    const orphans = spanishKeys().filter((k) => !used.has(k));
    expect(orphans).toEqual([]);
  });
});
