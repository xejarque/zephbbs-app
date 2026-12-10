import * as readline from 'node:readline/promises';
import { BbsClient, type ModemContact } from 'bbs-core';
import { t } from './i18n.ts';
import { type DiscoveredDevice, NobleBleTransport } from './noble-ble-transport.ts';

const SCAN_MS = 5000;
const CONTACTS_WAIT_MS = 20000;

export interface BleOptions {
  device?: string;
  bbs?: string;
}

/** Scans, picks a Companion, connects over BLE and selects the Repeater BBS contact. */
export async function connectBle(options: BleOptions): Promise<BbsClient> {
  const transport = new NobleBleTransport();

  console.log(t('Scanning for BLE Companions ({s}s)…', { s: SCAN_MS / 1000 }));
  const found = await transport.scan(SCAN_MS);
  const device = await chooseDevice(found, options.device);
  transport.selectDevice(device.id);

  console.log(t('Connecting to {name}…', { name: device.name }));
  await transport.connect();

  console.log(t('Waiting for contacts…'));
  const candidates = await waitForContacts(transport, options.bbs);
  for (const contact of candidates) {
    console.log(t('Trying {name} ({route})…', { name: contact.name, route: describeRoute(contact) }));
    if (await probeBbs(transport, contact)) {
      console.log(t('Talking to {name}.', { name: contact.name }));
      return new BbsClient(transport, { serialize: true });
    }
  }
  await transport.disconnect().catch(() => undefined);
  throw new Error(t('No BBS answered ({n} tried).', { n: candidates.length }));
}

async function chooseDevice(found: DiscoveredDevice[], wanted?: string): Promise<DiscoveredDevice> {
  const matches = wanted ? found.filter((d) => d.name.toLowerCase().includes(wanted.toLowerCase())) : found;
  if (matches.length === 0) {
    throw new Error(wanted ? t('No BLE device matching "{wanted}" found.', { wanted }) : t('No BLE Companion found.'));
  }
  if (matches.length === 1) return matches[0]!;

  matches.forEach((d, i) => console.log(`  ${i + 1}) ${d.name}  (${d.rssi} dBm)`));
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      const n = Number(await rl.question(t('Select device: ')));
      if (Number.isInteger(n) && n >= 1 && n <= matches.length) return matches[n - 1]!;
    }
  } finally {
    rl.close();
  }
}

const ZBBS_NAME = /zbbs/i;
const REPEATER_TYPE = 2;
const PROBE_TIMEOUT_MS = 20000;

function describeRoute(c: ModemContact): string {
  if (c.pathLen === undefined) return t('route unknown');
  return c.pathLen === 0 ? t('direct') : t('{n} hops', { n: c.pathLen });
}

const hops = (c: ModemContact): number => c.pathLen ?? Number.POSITIVE_INFINITY;

/**
 * BBS candidates, best first. An explicit name matches by substring and bypasses the filter;
 * otherwise only repeaters named "zbbs" qualify, direct links before multi-hop routes before
 * unknown routes, and the most recently heard advert breaks ties.
 */
export function rankContacts(contacts: ModemContact[], wanted?: string): ModemContact[] {
  if (wanted) return contacts.filter((c) => c.name.toLowerCase().includes(wanted.toLowerCase()));
  return contacts
    .filter((c) => c.type === REPEATER_TYPE && ZBBS_NAME.test(c.name))
    .sort((a, b) => hops(a) - hops(b) || (b.lastAdvert ?? 0) - (a.lastAdvert ?? 0));
}

/** Asks the candidate for HELLO with a short timeout: only an answer proves the BBS is reachable. */
async function probeBbs(transport: NobleBleTransport, contact: ModemContact): Promise<boolean> {
  transport.setTargetContact(contact.pkHex);
  const probe = new BbsClient(transport, { serialize: true, timeoutMs: PROBE_TIMEOUT_MS });
  try {
    await probe.hello();
    return true;
  } catch {
    return false;
  } finally {
    probe.setTransport(transport); // drops the probe's listener without closing the BLE link
  }
}

/** Waits for the Companion to finish its contact dump so a late zbbs contact is not missed. */
async function waitForContacts(transport: NobleBleTransport, wanted?: string): Promise<ModemContact[]> {
  const deadline = Date.now() + CONTACTS_WAIT_MS;
  for (;;) {
    const ranked = rankContacts(transport.getContacts(), wanted);
    const settled = transport.hasSyncedContacts() || Date.now() > deadline;
    if (ranked.length > 0 && (settled || wanted)) return ranked;
    if (settled) {
      throw new Error(
        wanted
          ? t('No contact matching "{wanted}" found.', { wanted })
          : t('No zbbs repeater found among the Companion contacts; use --bbs <name>.'),
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
