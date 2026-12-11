import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { type Locale, detectLocale, parseLocale, setLocale } from './i18n.ts';
import { DEFAULT_THEME, THEME_NAMES, type ThemeName, applyTheme } from './theme.ts';

/** "auto" follows the environment / OS; otherwise a language the user picked explicitly. */
export type LanguageChoice = 'auto' | Locale;
type Env = Record<string, string | undefined>;

export interface SettingsInit {
  env: Env;
  /** Config file; defaults to $ZEPHBBS_CONFIG or ~/.config/zephbbs-tui/config.json. */
  path?: string;
  /** Value of --lang, if given. */
  flag?: string;
  system?: () => string | undefined;
}

interface State {
  path: string;
  env: Env;
  system?: () => string | undefined;
  choice: LanguageChoice;
  theme: ThemeName;
  crt: boolean;
  /** --lang or ZEPHBBS_LANG is set, so it wins over the saved choice on every startup. */
  overridden: boolean;
}

let state: State = { path: '', env: {}, choice: 'auto', theme: DEFAULT_THEME, crt: false, overridden: false };

export function defaultConfigPath(env: Env): string {
  if (env.ZEPHBBS_CONFIG) return env.ZEPHBBS_CONFIG;
  const base = env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'zephbbs-tui', 'config.json');
}

type Preferences = Pick<State, 'choice' | 'theme' | 'crt'>;

function readPreferences(path: string): Preferences {
  let saved: { language?: string; theme?: string; crt?: boolean } = {};
  try {
    saved = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    // No file yet, or not readable: defaults.
  }
  return {
    choice: saved.language === 'es' || saved.language === 'en' ? saved.language : 'auto',
    theme: THEME_NAMES.find((name) => name === saved.theme) ?? DEFAULT_THEME,
    crt: saved.crt === true,
  };
}

/** Only what differs from the defaults is written, besides the language. */
function savePreferences(): void {
  if (!state.path) return;
  const { choice: language, theme, crt } = state;
  const changed = { language, ...(theme !== DEFAULT_THEME && { theme }), ...(crt && { crt }) };
  mkdirSync(dirname(state.path), { recursive: true });
  writeFileSync(state.path, `${JSON.stringify(changed, null, 2)}\n`);
}

/** Loads the saved preferences, applies the theme and the resulting language, and returns it. */
export function initSettings(init: SettingsInit): Locale {
  const path = init.path ?? defaultConfigPath(init.env);
  const preferences = readPreferences(path);
  const { choice } = preferences;
  applyTheme(preferences.theme);
  state = {
    path,
    env: init.env,
    system: init.system,
    ...preferences,
    overridden: parseLocale(init.flag) !== null || parseLocale(init.env.ZEPHBBS_LANG) !== null,
  };
  const locale = detectLocale({
    flag: init.flag,
    env: init.env,
    saved: choice === 'auto' ? undefined : choice,
    system: init.system,
  });
  setLocale(locale);
  return locale;
}

export function languageChoice(): LanguageChoice {
  return state.choice;
}

export function isLanguageOverridden(): boolean {
  return state.overridden;
}

/** What "auto" resolves to: the language of the environment / OS, ignoring any saved choice. */
export function systemLocale(): Locale {
  const { LC_ALL, LC_MESSAGES, LANG } = state.env;
  return detectLocale({ env: { LC_ALL, LC_MESSAGES, LANG }, system: state.system });
}

/** Applies the language right away, then saves it. Throws if saving fails (the language still applies). */
export function chooseLanguage(choice: LanguageChoice): void {
  state.choice = choice;
  setLocale(choice === 'auto' ? systemLocale() : choice);
  savePreferences();
}

export const themeChoice = (): ThemeName => state.theme;

export function chooseTheme(name: ThemeName): void {
  state.theme = name;
  applyTheme(name);
  savePreferences();
}

export const crtEnabled = (): boolean => state.crt;

export function enableCrt(enabled: boolean): void {
  state.crt = enabled;
  savePreferences();
}
