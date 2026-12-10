import { type CliRenderer, createCliRenderer } from '@opentui/core';
import { BbsClient, MockTransport } from 'bbs-core';
import { App } from './app.ts';
import { connectBle } from './ble-session.ts';
import { FullScreen } from './full-screen.ts';
import { type Locale, getLocale, macSystemLanguage } from './i18n.ts';
import { initSettings } from './settings.ts';
import { enableSound } from './sound.ts';

const USAGE: Record<Locale, string> = {
  en: `zephbbs-tui [--mock] [--device <name>] [--bbs <contact name>] [--lang es|en] [--mute]

  --mute             turn the retro sounds off
  --mock             run against the built-in mock BBS (no hardware)
  --device <name>    BLE Companion to connect to (substring match; prompts when ambiguous)
  --bbs <name>       BBS to dial straight away (defaults to choosing from the live list)
  --lang es|en       interface language (defaults to the system language; Spanish if undetected)`,
  es: `zephbbs-tui [--mock] [--device <nombre>] [--bbs <contacto>] [--lang es|en] [--mute]

  --mute             sin sonidos retro
  --mock             usa el BBS simulado integrado (sin hardware)
  --device <nombre>  Companion BLE al que conectar (coincidencia parcial; pregunta si es ambiguo)
  --bbs <nombre>     BBS a la que llamar directamente (por defecto, se elige de la lista)
  --lang es|en       idioma de la interfaz (por defecto, el del sistema; español si no se detecta)`,
};

function option(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

/** Over BLE, the link-up and the BBS choice happen on full-screen views before the app opens. */
async function createClient(args: string[], renderer: CliRenderer): Promise<BbsClient> {
  if (args.includes('--mock')) {
    return new BbsClient(new MockTransport({ latencyMs: 120, mediaFixtures: true }));
  }
  const screen = new FullScreen(renderer);
  try {
    const client = await connectBle({ device: option(args, '--device'), bbs: option(args, '--bbs') }, screen);
    screen.close();
    if (client) return client;
    renderer.destroy();
    process.exit(0);
  } catch (err) {
    screen.close();
    renderer.destroy();
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}

async function main(): Promise<void> {
  const args = Bun.argv.slice(2);
  initSettings({ flag: option(args, '--lang'), env: process.env, system: macSystemLanguage });
  if (args.includes('--help') || args.includes('-h')) {
    console.log(USAGE[getLocale()]);
    return;
  }

  enableSound(!args.includes('--mute'));
  const renderer = await createCliRenderer({ exitOnCtrlC: true });
  const client = await createClient(args, renderer);
  await client.connect();

  const quit = (): void => {
    app.stop();
    renderer.destroy();
    void client.disconnect().finally(() => process.exit(0));
  };
  // Over BLE the dialing screen already played the intro, so the splash is only for the mock.
  const app = new App(renderer, client, quit, { splash: args.includes('--mock') });
  await app.start();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
