import { createCliRenderer } from '@opentui/core';
import { BbsClient, MockTransport } from 'bbs-core';
import { App } from './app.ts';
import { connectBle } from './ble-session.ts';
import { type Locale, getLocale, macSystemLanguage } from './i18n.ts';
import { initSettings } from './settings.ts';

const USAGE: Record<Locale, string> = {
  en: `zephbbs-tui [--mock] [--device <name>] [--bbs <contact name>] [--lang es|en]

  --mock             run against the built-in mock BBS (no hardware)
  --device <name>    BLE Companion to connect to (substring match; prompts when ambiguous)
  --bbs <name>       Repeater BBS contact to talk to (defaults to the first one found)
  --lang es|en       interface language (defaults to the system language; Spanish if undetected)`,
  es: `zephbbs-tui [--mock] [--device <nombre>] [--bbs <contacto>] [--lang es|en]

  --mock             usa el BBS simulado integrado (sin hardware)
  --device <nombre>  Companion BLE al que conectar (coincidencia parcial; pregunta si es ambiguo)
  --bbs <nombre>     contacto Repeater BBS con el que hablar (por defecto, el primero)
  --lang es|en       idioma de la interfaz (por defecto, el del sistema; español si no se detecta)`,
};

function option(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

async function createClient(args: string[]): Promise<BbsClient> {
  if (args.includes('--mock')) {
    return new BbsClient(new MockTransport({ latencyMs: 120, mediaFixtures: true }));
  }
  return connectBle({ device: option(args, '--device'), bbs: option(args, '--bbs') });
}

async function main(): Promise<void> {
  const args = Bun.argv.slice(2);
  initSettings({ flag: option(args, '--lang'), env: process.env, system: macSystemLanguage });
  if (args.includes('--help') || args.includes('-h')) {
    console.log(USAGE[getLocale()]);
    return;
  }

  const client = await createClient(args);
  await client.connect();

  const renderer = await createCliRenderer({ exitOnCtrlC: true });
  const app = new App(renderer, client, () => {
    app.stop();
    renderer.destroy();
    void client.disconnect().finally(() => process.exit(0));
  });
  await app.start();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
