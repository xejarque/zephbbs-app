import { BbsClient } from 'bbs-core';
import { selectBbs } from './bbs-flow.ts';
import { type ConnectUi, ConnectView } from './connect-screen.ts';
import type { FullScreen } from './full-screen.ts';
import { t } from './i18n.ts';
import { type DiscoveredDevice, NobleBleTransport } from './noble-ble-transport.ts';
import { keepPlaying } from './sound.ts';

const SCAN_MS = 5000;
const SCAN_SOUND_MS = 2200;

export interface BleOptions {
  device?: string;
  bbs?: string;
}

/**
 * Links a Companion over BLE and lets the user choose a BBS. Resolves null when the user quits;
 * a failure stays on screen until a key is pressed, then rejects.
 */
export async function connectBle(options: BleOptions, screen: FullScreen): Promise<BbsClient | null> {
  const view = new ConnectView(screen);
  const transport = new NobleBleTransport();
  try {
    await linkCompanion(transport, view, options.device);
    const bbs = await selectBbs(screen, transport, { wanted: options.bbs });
    if (bbs) return new BbsClient(transport, { serialize: true });
    await transport.disconnect();
    return null;
  } catch (err) {
    await transport.disconnect().catch(() => undefined);
    await view.fail(err instanceof Error ? err.message : String(err));
    throw err;
  }
}

async function linkCompanion(transport: NobleBleTransport, ui: ConnectUi, wanted?: string): Promise<void> {
  ui.stage('scan', `${SCAN_MS / 1000}s`);
  const stopSound = keepPlaying('loading', SCAN_SOUND_MS);
  const found = await transport.scan(SCAN_MS).finally(stopSound);
  const device = await chooseDevice(found, ui, wanted);
  transport.selectDevice(device.id);

  ui.stage('connect', device.name);
  await transport.connect();
}

async function chooseDevice(found: DiscoveredDevice[], ui: ConnectUi, wanted?: string): Promise<DiscoveredDevice> {
  const matches = wanted ? found.filter((d) => d.name.toLowerCase().includes(wanted.toLowerCase())) : found;
  if (matches.length === 0) {
    throw new Error(wanted ? t('No BLE device matching "{wanted}" found.', { wanted }) : t('No BLE Companion found.'));
  }
  return matches.length === 1 ? matches[0]! : ui.chooseDevice(matches);
}
