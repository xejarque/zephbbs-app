import { afterEach, describe, expect, test } from 'bun:test';
import { lstatSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { getLocale, setLocale } from './i18n.ts';
import { chooseLanguage, defaultConfigPath, initSettings, isLanguageOverridden, languageChoice, systemLocale } from './settings.ts';

const tmp = () => join(mkdtempSync(join(tmpdir(), 'zephbbs-settings-')), 'sub', 'config.json');

afterEach(() => setLocale('en'));

describe('initSettings', () => {
  test('without a saved choice it follows the environment', () => {
    expect(initSettings({ path: tmp(), env: { LANG: 'en_US.UTF-8' } })).toBe('en');
    expect(languageChoice()).toBe('auto');
  });

  test('a saved choice beats LANG but not --lang or ZEPHBBS_LANG', () => {
    const path = tmp();
    initSettings({ path, env: {} });
    chooseLanguage('en');

    expect(initSettings({ path, env: { LANG: 'es_ES.UTF-8' } })).toBe('en');
    expect(languageChoice()).toBe('en');
    expect(initSettings({ path, env: { LANG: 'es_ES.UTF-8' }, flag: 'es' })).toBe('es');
    expect(initSettings({ path, env: { ZEPHBBS_LANG: 'es' } })).toBe('es');
  });

  test('flags overridden status', () => {
    expect(initSettings({ path: tmp(), env: {} })).toBeDefined();
    expect(isLanguageOverridden()).toBe(false);
    initSettings({ path: tmp(), env: {}, flag: 'en' });
    expect(isLanguageOverridden()).toBe(true);
    initSettings({ path: tmp(), env: { ZEPHBBS_LANG: 'es' } });
    expect(isLanguageOverridden()).toBe(true);
  });

  test('ignores a corrupt or unknown config file', () => {
    const path = tmp();
    initSettings({ path, env: {} });
    chooseLanguage('en');
    writeFileSync(path, '{ not json');
    expect(initSettings({ path, env: { LANG: 'es_ES' } })).toBe('es');
    writeFileSync(path, JSON.stringify({ language: 'klingon' }));
    expect(initSettings({ path, env: { LANG: 'es_ES' } })).toBe('es');
    expect(languageChoice()).toBe('auto');
    writeFileSync(path, 'null');
    expect(initSettings({ path, env: { LANG: 'es_ES' } })).toBe('es');
  });
});

describe('chooseLanguage', () => {
  test('applies immediately and creates the config directory', () => {
    const path = tmp();
    initSettings({ path, env: {} });
    chooseLanguage('en');
    expect(getLocale()).toBe('en');
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ language: 'en' });
  });

  test('auto returns to the system language and is saved as auto', () => {
    const path = tmp();
    initSettings({ path, env: { LANG: 'es_ES.UTF-8' } });
    chooseLanguage('en');
    chooseLanguage('auto');
    expect(getLocale()).toBe('es');
    expect(languageChoice()).toBe('auto');
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ language: 'auto' });
  });

  test('replaces the file in one step, through a symlink too', () => {
    const path = tmp();
    const link = join(mkdtempSync(join(tmpdir(), 'zephbbs-link-')), 'config.json');
    initSettings({ path, env: {} });
    chooseLanguage('es');
    symlinkSync(path, link);
    initSettings({ path: link, env: {} });
    chooseLanguage('en');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ language: 'en' });
    expect(readdirSync(dirname(path))).toEqual(['config.json']);
  });

  test('still applies the language when saving fails', () => {
    initSettings({ path: '/dev/null/cannot/write.json', env: {} });
    expect(() => chooseLanguage('en')).toThrow();
    expect(getLocale()).toBe('en');
  });

  test('systemLocale ignores the saved choice', () => {
    initSettings({ path: tmp(), env: { LANG: 'es_ES.UTF-8' } });
    chooseLanguage('en');
    expect(systemLocale()).toBe('es');
  });
});

describe('defaultConfigPath', () => {
  test('honours ZEPHBBS_CONFIG, then XDG_CONFIG_HOME', () => {
    expect(defaultConfigPath({ ZEPHBBS_CONFIG: '/x/c.json', XDG_CONFIG_HOME: '/y' })).toBe('/x/c.json');
    expect(defaultConfigPath({ XDG_CONFIG_HOME: '/y' })).toBe('/y/zephbbs-tui/config.json');
    expect(defaultConfigPath({})).toMatch(/\.config\/zephbbs-tui\/config\.json$/);
  });
});
