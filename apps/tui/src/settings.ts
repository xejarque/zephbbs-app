import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { type Locale, detectLocale, parseLocale, setLocale } from './i18n.ts';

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
  /** --lang or ZEPHBBS_LANG is set, so it wins over the saved choice on every startup. */
  overridden: boolean;
}

let state: State = { path: '', env: {}, choice: 'auto', overridden: false };

export function defaultConfigPath(env: Env): string {
  if (env.ZEPHBBS_CONFIG) return env.ZEPHBBS_CONFIG;
  const base = env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'zephbbs-tui', 'config.json');
}

function readChoice(path: string): LanguageChoice {
  try {
    const language = (JSON.parse(readFileSync(path, 'utf8')) as { language?: string }).language;
    return language === 'es' || language === 'en' ? language : 'auto';
  } catch {
    return 'auto';
  }
}

/** Loads the saved preferences, applies the resulting language and returns it. */
export function initSettings(init: SettingsInit): Locale {
  const path = init.path ?? defaultConfigPath(init.env);
  const choice = readChoice(path);
  state = {
    path,
    env: init.env,
    system: init.system,
    choice,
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
  if (!state.path) return;
  mkdirSync(dirname(state.path), { recursive: true });
  writeFileSync(state.path, `${JSON.stringify({ language: choice }, null, 2)}\n`);
}
