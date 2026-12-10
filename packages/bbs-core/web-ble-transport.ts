import {
  BBS_RX_UUID,
  BBS_SVC_UUID,
  BBS_TX_UUID,
  CMD_APP_START,
  CMD_GET_CONTACTS,
  CMD_SEND_TXT_MSG,
  CMD_SYNC_NEXT_MSG,
  MODEM_CMD_LIST_CONTACTS,
  MODEM_CMD_SELF_INFO,
  NUS_RX_UUID,
  NUS_SVC_UUID,
  NUS_TX_UUID,
  PACKET_CONTACT,
  PACKET_CONTACT_END,
  PACKET_CONTACT_MSG_V3,
  PACKET_SELF_INFO,
  PUSH_MSG_WAITING,
  type ModemContact,
  bytesToHex,
  decodeModemEvent,
  encodeModemSendDm,
  hexToBytes,
  utf8Decode,
  utf8Encode,
} from './protocol.ts';
import type { BbsTransport, BbsTransportStatus } from './transport.ts';

interface GattCharacteristicLike {
  writeValue(value: Uint8Array): Promise<void>;
  startNotifications(): Promise<unknown>;
  addEventListener(type: string, listener: (ev: { target?: { value?: DataView } }) => void): void;
}

interface GattServiceLike {
  getCharacteristic(uuid: string): Promise<GattCharacteristicLike>;
}

interface GattServerLike {
  connected: boolean;
  connect(): Promise<GattServerLike>;
  disconnect(): void;
  getPrimaryService(uuid: string): Promise<GattServiceLike>;
}

interface BluetoothDeviceLike {
  name?: string;
  gatt?: GattServerLike;
}

interface BluetoothScanFilterLike {
  services?: string[];
  namePrefix?: string;
}

interface NavigatorBluetoothLike {
  requestDevice(options: {
    acceptAllDevices?: boolean;
    filters?: BluetoothScanFilterLike[];
    optionalServices?: string[];
  }): Promise<BluetoothDeviceLike>;
}

export class WebBleTransport implements BbsTransport {
  mode: 'ble-modem' | 'ble-nus' = 'ble-modem';
  status: BbsTransportStatus = 'disconnected';
  deviceName = '';

  private device: BluetoothDeviceLike | null = null;
  private rxChar: GattCharacteristicLike | null = null;
  private contacts: ModemContact[] = [];
  private targetPkHex = '';
  private lineListeners = new Set<(line: string) => void>();
  private contactListeners = new Set<(contacts: ModemContact[]) => void>();

  static isSupported(): boolean {
    const nav = (globalThis as { navigator?: { bluetooth?: NavigatorBluetoothLike } }).navigator;
    return Boolean(nav?.bluetooth);
  }

  getContacts(): ModemContact[] {
    return [...this.contacts];
  }

  getTargetContact(): string {
    return this.targetPkHex;
  }

  setTargetContact(pkHex: string): void {
    this.targetPkHex = pkHex;
  }

  onContacts(cb: (contacts: ModemContact[]) => void): () => void {
    this.contactListeners.add(cb);
    return () => this.contactListeners.delete(cb);
  }

  onLine(cb: (line: string) => void): () => void {
    this.lineListeners.add(cb);
    return () => this.lineListeners.delete(cb);
  }

  private emitLine(line: string): void {
    for (const cb of this.lineListeners) cb(line);
  }

  private addOrUpdateContact(c: ModemContact): void {
    const idx = this.contacts.findIndex((x) => x.pkHex === c.pkHex);
    if (idx >= 0) this.contacts[idx] = c;
    else this.contacts.push(c);
    if (!this.targetPkHex) this.targetPkHex = c.pkHex;
    for (const cb of this.contactListeners) cb(this.getContacts());
  }

  async connect(): Promise<void> {
    const nav = (globalThis as { navigator?: { bluetooth?: NavigatorBluetoothLike } }).navigator;
    if (!nav?.bluetooth) {
      throw new Error('Web Bluetooth is not available in this browser (use Chrome on desktop/Android).');
    }

    this.status = 'connecting';
    this.contacts = [];
    this.targetPkHex = '';

    try {
      const dev = await nav.bluetooth.requestDevice({
        filters: [
          { services: [BBS_SVC_UUID] },
          { services: [NUS_SVC_UUID] },
          { namePrefix: 'MeshCore' },
          { namePrefix: 'ZephCore' },
          { namePrefix: 'Zephta' },
        ],
        optionalServices: [BBS_SVC_UUID, NUS_SVC_UUID],
      });
      if (!dev.gatt) throw new Error('Selected BLE device has no GATT server.');
      const server = await dev.gatt.connect();
      this.device = dev;
      this.deviceName = dev.name || 'Companion';

      try {
        const svc = await server.getPrimaryService(BBS_SVC_UUID);
        const rx = await svc.getCharacteristic(BBS_RX_UUID);
        const tx = await svc.getCharacteristic(BBS_TX_UUID);
        await tx.startNotifications();
        tx.addEventListener('characteristicvaluechanged', (ev) => {
          const dv = ev.target?.value;
          if (!dv) return;
          this.handleModemPacket(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
        });
        this.rxChar = rx;
        this.mode = 'ble-modem';
        this.status = 'connected';
        await rx.writeValue(new Uint8Array([MODEM_CMD_SELF_INFO]));
        await rx.writeValue(new Uint8Array([MODEM_CMD_LIST_CONTACTS]));
      } catch {
        const svc = await server.getPrimaryService(NUS_SVC_UUID);
        const rx = await svc.getCharacteristic(NUS_RX_UUID);
        const tx = await svc.getCharacteristic(NUS_TX_UUID);
        await tx.startNotifications();
        tx.addEventListener('characteristicvaluechanged', (ev) => {
          const dv = ev.target?.value;
          if (!dv) return;
          this.handleNusPacket(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
        });
        this.rxChar = rx;
        this.mode = 'ble-nus';
        this.status = 'connected';
        await rx.writeValue(new Uint8Array([CMD_APP_START, 3, 0, 0, 0, 0, 0, 0x5a]));
      }
    } catch (err) {
      this.status = 'disconnected';
      throw err;
    }
  }

  async disconnect(): Promise<void> {
    try {
      this.device?.gatt?.disconnect();
    } finally {
      this.device = null;
      this.rxChar = null;
      this.status = 'disconnected';
    }
  }

  async refreshContacts(): Promise<void> {
    if (!this.rxChar || this.status !== 'connected') return;
    if (this.mode === 'ble-modem') {
      await this.rxChar.writeValue(new Uint8Array([MODEM_CMD_LIST_CONTACTS]));
    } else {
      await this.rxChar.writeValue(new Uint8Array([CMD_GET_CONTACTS]));
    }
  }

  async sendLine(line: string): Promise<void> {
    if (!this.rxChar || this.status !== 'connected') {
      throw new Error('BLE Companion is not connected.');
    }
    if (!this.targetPkHex) {
      throw new Error('Select a target Repeater BBS contact first.');
    }
    if (this.mode === 'ble-modem') {
      const frame = encodeModemSendDm(this.targetPkHex, line);
      await this.rxChar.writeValue(frame);
      return;
    }

    const pk = hexToBytes(this.targetPkHex);
    const txtBytes = utf8Encode(line);
    const frame = new Uint8Array(13 + txtBytes.length);
    const ts = Math.floor(Date.now() / 1000);
    frame[0] = CMD_SEND_TXT_MSG;
    frame[1] = 0x00;
    frame[2] = 0x00;
    frame[3] = ts & 0xff;
    frame[4] = (ts >> 8) & 0xff;
    frame[5] = (ts >> 16) & 0xff;
    frame[6] = (ts >> 24) & 0xff;
    frame.set(pk.subarray(0, 6), 7);
    frame.set(txtBytes, 13);
    await this.rxChar.writeValue(frame);
  }

  private handleModemPacket(u8: Uint8Array): void {
    const ev = decodeModemEvent(u8);
    if (ev.type === 'contacts') {
      for (const c of ev.contacts) this.addOrUpdateContact(c);
    } else if (ev.type === 'rxDm') {
      this.emitLine(ev.text);
    }
  }

  private handleNusPacket(u8: Uint8Array): void {
    if (!u8 || u8.length === 0) return;
    const code = u8[0]!;
    if (code === PACKET_SELF_INFO) {
      void this.rxChar?.writeValue(new Uint8Array([CMD_GET_CONTACTS]));
    } else if (code === PACKET_CONTACT && u8.length >= 132) {
      const pkHex = bytesToHex(u8.subarray(1, 7));
      const type = u8[33]!;
      let end = 100;
      while (end < 132 && u8[end] !== 0) end++;
      const name = utf8Decode(u8.subarray(100, end)) || pkHex;
      this.addOrUpdateContact({ pkHex, type, name });
    } else if (code === PACKET_CONTACT_END) {
      // Contacts synced
    } else if (code === PUSH_MSG_WAITING) {
      void this.rxChar?.writeValue(new Uint8Array([CMD_SYNC_NEXT_MSG]));
    } else if (code === PACKET_CONTACT_MSG_V3 && u8.length >= 17) {
      const text = utf8Decode(u8.subarray(16));
      this.emitLine(text);
      void this.rxChar?.writeValue(new Uint8Array([CMD_SYNC_NEXT_MSG]));
    }
  }
}
