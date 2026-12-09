import * as readline from 'node:readline/promises';
import { BbsClient } from 'bbs-core';
import { t } from './i18n.ts';
import { type DiscoveredDevice, NobleBleTransport } from './noble-ble-transport.ts';

const SCAN_MS = 5000;
const CONTACTS_WAIT_MS = 6000;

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

  return new BbsClient(transport);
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

async function waitForContact(transport: NobleBleTransport, wanted?: string) {
  const pick = () => {
    const contacts = transport.getContacts();
    return wanted ? contacts.find((c) => c.name.toLowerCase().includes(wanted.toLowerCase())) : contacts[0];
  };
  const deadline = Date.now() + CONTACTS_WAIT_MS;
  for (;;) {
    const contact = pick();
    if (contact) return contact;
    if (Date.now() > deadline) {
      throw new Error(wanted ? t('No contact matching "{wanted}" found.', { wanted }) : t('The Companion reported no contacts.'));
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
