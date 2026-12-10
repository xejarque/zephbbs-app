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
  const contact = await waitForContact(transport, options.bbs);
  transport.setTargetContact(contact.pkHex);
  console.log(t('Talking to {name}.', { name: contact.name }));

  return new BbsClient(transport, { serialize: true });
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

const BBS_NAME = /\bBBS\b/i;

/** Contact the user asked for; otherwise the ones named "BBS" first, then everything else. */
export function pickContact(contacts: ModemContact[], wanted?: string): ModemContact | undefined {
  if (wanted) return contacts.find((c) => c.name.toLowerCase().includes(wanted.toLowerCase()));
  return contacts.find((c) => BBS_NAME.test(c.name)) ?? contacts[0];
}

/** Waits for the Companion to finish its contact dump so a late "BBS" contact is not missed. */
async function waitForContact(transport: NobleBleTransport, wanted?: string): Promise<ModemContact> {
  const deadline = Date.now() + CONTACTS_WAIT_MS;
  for (;;) {
    const contact = pickContact(transport.getContacts(), wanted);
    const settled = transport.hasSyncedContacts() || Date.now() > deadline;
    if (contact && (settled || wanted)) return contact;
    if (settled) {
      throw new Error(wanted ? t('No contact matching "{wanted}" found.', { wanted }) : t('The Companion reported no contacts.'));
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
