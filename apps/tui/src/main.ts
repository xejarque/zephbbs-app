import { dirname, join } from 'node:path';
import { type CliRenderer, createCliRenderer } from '@opentui/core';
import { BbsClient, GattBbsTransport, MockRepeaterLink, MockTransport, mockContacts } from 'bbs-core';
import { App } from './app.ts';
import { playBoot } from './boot-screen.ts';
import { type BbsSession, connectBle } from './ble-session.ts';
import { showCrtEffect } from './crt.ts';
import { explain } from './errors.ts';
import { FullScreen, onCtrlC } from './full-screen.ts';
import { type Locale, getLocale, macSystemLanguage } from './i18n.ts';
import { type Mesh, useMesh } from './node-service.ts';
import { ReadingCache, useReadingCache } from './reading-cache.ts';
import { demoRadio } from './radio.ts';
import { crtEnabled, defaultConfigPath, initSettings } from './settings.ts';
import { enableSound } from './sound.ts';
import { plain } from './text.ts';

const USAGE: Record<Locale, string> = {
  en: `zbbs [--mock] [--salas] [--device <name>] [--bbs <contact name>] [--lang es|en] [--mute]

  --salas            open room chat over NUS without dialling a BBS
  --mute             turn the retro sounds off
  --mock             run against the built-in mock BBS (no hardware)
  --device <name>    BLE Companion to connect to (substring match; prompts when ambiguous)
  --bbs <name>       BBS to dial straight away (defaults to choosing from the live list)
  --lang es|en       interface language (defaults to the system language; Spanish if undetected)`,
  es: `zbbs [--mock] [--salas] [--device <nombre>] [--bbs <contacto>] [--lang es|en] [--mute]

  --salas            abrir salas por NUS sin llamar a una BBS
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

/** Each look costs two radio requests, so not too often. */
const NEWS_CHECK_MS = 5 * 60_000;

async function boot(renderer: CliRenderer): Promise<void> {
  const screen = new FullScreen(renderer);
  await playBoot(screen);
  screen.close();
}

/** Over BLE, the link-up and the BBS choice happen on full-screen views before the app opens. */
async function createSession(args: string[], renderer: CliRenderer): Promise<BbsSession> {
  if (args.includes('--mock')) {
    return { client: new BbsClient(new MockTransport({ latencyMs: 120, mediaFixtures: true })), radio: demoRadio() };
  }
  const screen = new FullScreen(renderer);
  try {
    const session = await connectBle({ device: option(args, '--device'), bbs: option(args, '--bbs'), rooms: args.includes('--salas') }, screen);
    screen.close();
    if (session) return session;
    renderer.destroy();
    process.exit(0);
  } catch (err) {
    screen.close();
    renderer.destroy();
    fail(err);
  }
}

/** How the repeater sections reach the mesh: through the same Companion, or the pretend one. */
function meshFor({ transport }: BbsClient): Mesh {
  if (transport instanceof GattBbsTransport) {
    return {
      link: transport,
      contacts: () => transport.getContacts(),
      bbsName: () => transport.getContacts().find((c) => c.pkHex === transport.getTargetContact())?.name ?? '',
    };
  }
  return { link: new MockRepeaterLink({ latencyMs: 120 }), contacts: mockContacts, bbsName: () => 'V43-Repeater ZBBS' };
}

/** Each BBS keeps its own saved copies. */
function bbsKey({ transport }: BbsClient): string {
  return (transport instanceof GattBbsTransport && transport.getTargetContact()) || 'default';
}

async function main(args = Bun.argv.slice(2)): Promise<void> {
  initSettings({ flag: option(args, '--lang'), env: process.env, system: macSystemLanguage });
  if (args.includes('--help') || args.includes('-h')) {
    console.log(USAGE[getLocale()]);
    return;
  }

  enableSound(!args.includes('--mute'));
  const renderer = await createCliRenderer({ exitOnCtrlC: false });
  let quit = (): void => {
    renderer.destroy();
    process.exit(0);
  };
  onCtrlC(renderer, () => quit());
  showCrtEffect(renderer, crtEnabled());
  await boot(renderer);
  const { client, radio } = await createSession(args, renderer);
  await client.connect();
  const mock = args.includes('--mock');
  const rooms = !mock && args.includes('--salas');
  // Pretend readings are not worth keeping.
  const dataFile = (name: string) => (mock ? undefined : join(dirname(defaultConfigPath(process.env)), name));
  useMesh(meshFor(client), { historyPath: dataFile('history.json') });
  useReadingCache(new ReadingCache(rooms ? undefined : dataFile(`cache-${bbsKey(client)}.json`)));

  const changeBbs = async (): Promise<void> => {
    app.stop();
    renderer.destroy();
    await client.disconnect();
    const next = args.filter((arg, i) => !['--device', '--bbs', '--salas'].includes(arg) && !['--device', '--bbs'].includes(args[i - 1] ?? ''));
    await main(next);
  };
  quit = (): void => {
    app.stop();
    renderer.destroy();
    void client.disconnect().finally(() => process.exit(0));
  };
  const app = new App(renderer, client, () => quit(), {
    radio, startView: rooms ? 'rooms' : 'boards', watchMs: rooms ? undefined : NEWS_CHECK_MS,
    changeBbs: mock ? undefined : () => void changeBbs().catch(fail),
  });
  await app.start();
}

function fail(err: unknown): never {
  // It may quote a device name, which comes from the air.
  console.error(plain(explain(err)));
  process.exit(1);
}

main().catch(fail);
