import noble, { type Characteristic, type Peripheral } from '@stoprocent/noble';
import {
  BBS_RX_UUID,
  BBS_SVC_UUID,
  BBS_TX_UUID,
  type GattBleMode,
  GattBbsTransport,
  NUS_RX_UUID,
  NUS_SVC_UUID,
  NUS_TX_UUID,
} from 'bbs-core';
import { t } from './i18n.ts';

export interface DiscoveredDevice {
  id: string;
  name: string;
  rssi: number;
}

const NAME_PREFIXES = ['meshcore', 'zephcore', 'zepht'];
const stripDashes = (uuid: string): string => uuid.replaceAll('-', '').toLowerCase();

function looksLikeCompanion(p: Peripheral): boolean {
  const name = (p.advertisement.localName ?? '').toLowerCase();
  const services = (p.advertisement.serviceUuids ?? []).map((u) => u.toLowerCase());
  return (
    NAME_PREFIXES.some((prefix) => name.startsWith(prefix)) ||
    services.includes(stripDashes(BBS_SVC_UUID)) ||
    services.includes(stripDashes(NUS_SVC_UUID))
  );
}

const STEP_TIMEOUT_MS = 15000;
const MAIN_ANSWER_TIMEOUT_MS = 5000;
/** Hanging up a link that never came up may not be answered at all. */
const HANG_UP_TIMEOUT_MS = 3000;

/** Rejects with the name of the step that never answered, so a stuck BLE link is not a silent hang. */
function withTimeout<T>(step: string, work: Promise<T>, ms = STEP_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(t('BLE step "{step}" did not answer in {s}s.', { step, s: ms / 1000 }))), ms);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

async function waitForPoweredOn(timeoutMs: number): Promise<void> {
  if (noble.state === 'poweredOn') return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      noble.removeListener('stateChange', onState);
      reject(new Error(t('Bluetooth adapter not ready (state: {state}). Check permissions and that Bluetooth is on.', { state: noble.state })));
    }, timeoutMs);
    const onState = (state: string): void => {
      if (state !== 'poweredOn') return;
      clearTimeout(timer);
      noble.removeListener('stateChange', onState);
      resolve();
    };
    noble.on('stateChange', onState);
  });
}

/** Asked only when the Companion offers both connections. */
export type ChooseLink = () => Promise<GattBleMode>;

interface Channel {
  rx: Characteristic;
  tx: Characteristic;
}

/** BbsTransport for desktop terminals: BLE central through noble (CoreBluetooth / BlueZ / WinRT). */
export class NobleBleTransport extends GattBbsTransport {
  private readonly known = new Map<string, Peripheral>();
  private selectedId: string | null = null;
  private peripheral: Peripheral | null = null;

  /** Scans for Companion-looking devices; resolves with the ones seen after `durationMs`. */
  async scan(durationMs = 4000, onFound?: (device: DiscoveredDevice) => void): Promise<DiscoveredDevice[]> {
    await waitForPoweredOn(8000);
    const onDiscover = (p: Peripheral): void => {
      if (!looksLikeCompanion(p) || this.known.has(p.id)) return;
      this.known.set(p.id, p);
      onFound?.(this.describe(p));
    };
    noble.on('discover', onDiscover);
    try {
      await noble.startScanningAsync([], false);
      await new Promise((resolve) => setTimeout(resolve, durationMs));
    } finally {
      await noble.stopScanningAsync();
      noble.removeListener('discover', onDiscover);
    }
    return [...this.known.values()].map((p) => this.describe(p));
  }

  selectDevice(id: string): void {
    if (!this.known.has(id)) throw new Error(t('Unknown device {id}; run scan() first.', { id }));
    this.selectedId = id;
  }

  async connect(chooseLink: ChooseLink = async () => 'ble-modem'): Promise<void> {
    if (!this.selectedId) throw new Error(t('No BLE device selected.'));
    const peripheral = this.known.get(this.selectedId);
    if (!peripheral) throw new Error(t('Selected BLE device is no longer known; scan again.'));

    this.status = 'connecting';
    this.resetSession();
    try {
      await this.link(peripheral);
      this.peripheral = peripheral;
      this.deviceName = peripheral.advertisement.localName || 'Companion';
      peripheral.once('disconnect', () => this.clearLink());
      await this.openSession(peripheral, chooseLink);
    } catch (err) {
      this.status = 'disconnected';
      await withTimeout('disconnect', peripheral.disconnectAsync(), HANG_UP_TIMEOUT_MS).catch(() => undefined);
      throw err;
    }
  }

  async disconnect(): Promise<void> {
    try {
      await this.peripheral?.disconnectAsync();
    } finally {
      this.peripheral = null;
      this.clearLink();
    }
  }

  /** A computer holding keys the Companion has forgotten is refused without ever asking for the PIN. */
  private async link(peripheral: Peripheral): Promise<void> {
    try {
      await withTimeout('connect', peripheral.connectAsync());
    } catch {
      throw new Error(
        t('Could not connect to {name}. If this computer was paired with it before, forget it in the Bluetooth settings and try again.', {
          name: this.describe(peripheral).name,
        }),
      );
    }
  }

  /** The second connection is the Companion's BBS modem; the main one is its Nordic UART. */
  private async openSession(peripheral: Peripheral, chooseLink: ChooseLink): Promise<void> {
    const modem = await this.openChannel(peripheral, BBS_SVC_UUID, BBS_RX_UUID, BBS_TX_UUID, (u8) =>
      this.handleModemPacket(u8),
    ).catch(() => null);
    if (modem && (await chooseLink()) === 'ble-modem') {
      await this.startModemSession((bytes) => this.write(modem.rx, bytes));
      return;
    }
    if (modem) await withTimeout('unsubscribe', modem.tx.unsubscribeAsync());
    await this.openMainSession(peripheral);
  }

  /** The Companion serves one app at a time here, so a second one gets no answer. */
  private async openMainSession(peripheral: Peripheral): Promise<void> {
    let heard = (): void => undefined;
    const answer = new Promise<void>((resolve) => (heard = resolve));
    const { rx } = await this.openChannel(peripheral, NUS_SVC_UUID, NUS_RX_UUID, NUS_TX_UUID, (u8) => {
      heard();
      this.handleNusPacket(u8);
    });
    try {
      await this.startNusSession((bytes) => this.write(rx, bytes));
      await withTimeout('answer', answer, MAIN_ANSWER_TIMEOUT_MS);
    } catch {
      throw new Error(
        t('The main connection of {name} does not answer. Is your phone using it?', { name: this.describe(peripheral).name }),
      );
    }
  }

  private describe(p: Peripheral): DiscoveredDevice {
    return { id: p.id, name: p.advertisement.localName || p.address || p.id, rssi: p.rssi };
  }

  private write(rx: Characteristic, bytes: Uint8Array): Promise<void> {
    return withTimeout('write', rx.writeAsync(Buffer.from(bytes), false));
  }

  private async openChannel(
    peripheral: Peripheral,
    serviceUuid: string,
    rxUuid: string,
    txUuid: string,
    onPacket: (u8: Uint8Array) => void,
  ): Promise<Channel> {
    const rxId = stripDashes(rxUuid);
    const txId = stripDashes(txUuid);
    const { characteristics } = await withTimeout(
      'discover',
      peripheral.discoverSomeServicesAndCharacteristicsAsync([stripDashes(serviceUuid)], [rxId, txId]),
    );
    const rx = characteristics.find((c) => c.uuid === rxId);
    const tx = characteristics.find((c) => c.uuid === txId);
    if (!rx || !tx) throw new Error(t('Service {uuid} not exposed by device.', { uuid: serviceUuid }));
    tx.on('data', (data: Buffer) => onPacket(new Uint8Array(data)));
    await withTimeout('subscribe', tx.subscribeAsync());
    return { rx, tx };
  }
}
