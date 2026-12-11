import {
  CMD_APP_START,
  CMD_GET_CONTACTS,
  CMD_SEND_SELF_ADVERT,
  CMD_SEND_TXT_MSG,
  CMD_SYNC_NEXT_MSG,
  MODEM_CMD_COMPANION,
  MODEM_CMD_LIST_CONTACTS,
  MODEM_CMD_SELF_INFO,
  MODEM_CONTACTS_FULL,
  MODEM_FRAME_MAX_BYTES,
  PACKET_CHANNEL_MSG_V2,
  PACKET_CHANNEL_MSG_V3,
  PACKET_CONTACT,
  PACKET_CONTACT_END,
  PACKET_CONTACT_MSG_V3,
  PACKET_CONTACT_MSG_V2,
  PACKET_SELF_INFO,
  PUSH_MSG_WAITING,
  type ModemContact,
  bytesToHex,
  decodeModemEvent,
  encodeModemSendDm,
  hexToBytes,
  isSysOpReply,
  utf8Decode,
  utf8Encode,
} from './protocol.ts';
import { RepeaterError, TXT_TYPE_CLI } from './repeater.ts';
import type { BbsTransport, BbsTransportStatus } from './transport.ts';

export type GattWriter = (bytes: Uint8Array) => Promise<void>;
export type GattBleMode = 'ble-modem' | 'ble-nus';

/**
 * Platform-independent half of a BLE Companion link.
 *
 * Subclasses own device discovery, connecting and notification wiring (Web Bluetooth,
 * noble, ...). Once a GATT service is open they hand the TX-notification bytes to
 * `handleModemPacket` / `handleNusPacket` and start the session with
 * `startModemSession` / `startNusSession`, which is everything protocol-related.
 */
export abstract class GattBbsTransport implements BbsTransport {
  mode: GattBleMode = 'ble-modem';
  status: BbsTransportStatus = 'disconnected';
  deviceName = '';

  protected writer: GattWriter | null = null;
  private contacts: ModemContact[] = [];
  private contactsSynced = false;
  private syncingContacts = false;
  private messageWaiting = false;
  private modemCarriesCompanionFrames = false;
  private targetPkHex = '';
  private lastTimestamp = 0;
  private lineListeners = new Set<(line: string) => void>();
  private contactListeners = new Set<(contacts: ModemContact[]) => void>();
  private frameListeners = new Set<(frame: Uint8Array) => void>();

  abstract connect(): Promise<void>;
  abstract disconnect(): Promise<void>;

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

  /** Every raw Companion frame, for requests that aren't BBS lines (repeater status, trace...). */
  onFrame(cb: (frame: Uint8Array) => void): () => void {
    this.frameListeners.add(cb);
    return () => this.frameListeners.delete(cb);
  }

  async sendFrame(frame: Uint8Array): Promise<void> {
    if (!this.writer || this.status !== 'connected') {
      throw new Error('BLE Companion is not connected.');
    }
    if (this.mode === 'ble-nus') {
      await this.writer(frame);
      return;
    }
    if (!this.modemCarriesCompanionFrames) {
      throw new RepeaterError('firmware');
    }
    if (frame.length >= MODEM_FRAME_MAX_BYTES) {
      throw new Error('Command too long for this connection.');
    }
    await this.writer(Uint8Array.of(MODEM_CMD_COMPANION, ...frame));
  }

  async refreshContacts(): Promise<void> {
    if (!this.writer || this.status !== 'connected') return;
    await this.writer(this.mode === 'ble-modem' ? listModemContacts() : Uint8Array.of(CMD_GET_CONTACTS));
  }

  async sendLine(line: string): Promise<void> {
    if (!this.writer || this.status !== 'connected') {
      throw new Error('BLE Companion is not connected.');
    }
    if (!this.targetPkHex) {
      throw new Error('Select a target Repeater BBS contact first.');
    }
    if (this.mode === 'ble-modem') {
      await this.writer(encodeModemSendDm(this.targetPkHex, line));
      return;
    }
    await this.writer(this.encodeNusTextMessage(line));
  }

  /**
   * Announces the Companion's own identity. A BBS only answers keys it has heard advertise since
   * it booted, so this goes out before the first message. `flood` reaches nodes beyond one hop.
   */
  async sendSelfAdvert(flood: boolean): Promise<void> {
    const reachesCompanion = this.mode === 'ble-nus' || this.modemCarriesCompanionFrames;
    if (this.status !== 'connected' || !reachesCompanion) return;
    await this.sendFrame(Uint8Array.of(CMD_SEND_SELF_ADVERT, flood ? 1 : 0));
  }

  /** True once the Companion has finished dumping its contact list. */
  hasSyncedContacts(): boolean {
    return this.contactsSynced;
  }

  protected resetSession(): void {
    this.contacts = [];
    this.targetPkHex = '';
    this.contactsSynced = false;
    this.syncingContacts = false;
    this.messageWaiting = false;
    this.modemCarriesCompanionFrames = false;
  }

  protected clearLink(): void {
    this.writer = null;
    this.status = 'disconnected';
  }

  protected async startModemSession(writer: GattWriter): Promise<void> {
    this.writer = serializeWrites(writer);
    this.mode = 'ble-modem';
    this.status = 'connected';
    await this.writer(new Uint8Array([MODEM_CMD_SELF_INFO]));
    await this.writer(listModemContacts());
  }

  protected async startNusSession(writer: GattWriter): Promise<void> {
    this.writer = serializeWrites(writer);
    this.mode = 'ble-nus';
    this.status = 'connected';
    await this.writer(new Uint8Array([CMD_APP_START, 3, 0, 0, 0, 0, 0, 0x5a]));
  }

  protected handleModemPacket(u8: Uint8Array): void {
    const ev = decodeModemEvent(u8);
    if (ev.type === 'self') {
      this.modemCarriesCompanionFrames = ev.carriesCompanionFrames;
    } else if (ev.type === 'companion') {
      this.handleModemCompanionFrame(ev.frame);
    } else if (ev.type === 'contacts') {
      for (const c of ev.contacts) this.addOrUpdateContact(c);
      this.contactsSynced ||= ev.done;
    } else if (ev.type === 'rxDm') {
      this.emitLine(ev.text, ev.fromPkHex);
    }
  }

  private handleModemCompanionFrame(frame: Uint8Array): void {
    if (frame[0] === PACKET_CONTACT && frame.length >= 132) {
      this.addOrUpdateContact(this.decodeNusContact(frame));
    } else {
      this.emitFrame(frame);
    }
  }

  /**
   * The Companion queues every inbound message (channel traffic included) and only hands over
   * the next one after CMD_SYNC_NEXT_MSG. The BBS reply can sit behind channel messages, so
   * each one must be drained; while the contact dump runs the drain is deferred until it ends.
   */
  protected handleNusPacket(u8: Uint8Array): void {
    if (!u8 || u8.length === 0) return;
    this.emitFrame(u8);
    const code = u8[0]!;
    if (code === PACKET_SELF_INFO) {
      this.syncingContacts = true;
      void this.writer?.(new Uint8Array([CMD_GET_CONTACTS]));
    } else if (code === PACKET_CONTACT && u8.length >= 132) {
      this.addOrUpdateContact(this.decodeNusContact(u8));
    } else if (code === PACKET_CONTACT_END) {
      this.syncingContacts = false;
      this.contactsSynced = true;
      if (this.messageWaiting) this.drainNextMessage();
    } else if (code === PUSH_MSG_WAITING || code === PACKET_CHANNEL_MSG_V3 || code === PACKET_CHANNEL_MSG_V2) {
      this.drainNextMessage();
    } else if (code === PACKET_CONTACT_MSG_V3 || code === PACKET_CONTACT_MSG_V2) {
      const keyOffset = code === PACKET_CONTACT_MSG_V3 ? 4 : 1;
      const textOffset = keyOffset + 12;
      const isCliReply = u8[keyOffset + 7] === TXT_TYPE_CLI;
      if (u8.length > textOffset && !isCliReply) {
        this.emitLine(utf8Decode(u8.subarray(textOffset)), bytesToHex(u8.subarray(keyOffset, keyOffset + 6)));
      }
      this.drainNextMessage();
    }
  }

  private drainNextMessage(): void {
    if (this.syncingContacts) {
      this.messageWaiting = true;
      return;
    }
    this.messageWaiting = false;
    void this.writer?.(new Uint8Array([CMD_SYNC_NEXT_MSG]));
  }

  private decodeNusContact(u8: Uint8Array): ModemContact {
    const pkHex = bytesToHex(u8.subarray(1, 7));
    const type = u8[33]!;
    let end = 100;
    while (end < 132 && u8[end] !== 0) end++;
    const name = utf8Decode(u8.subarray(100, end)) || pkHex;
    const rawPathLen = u8[35]!;
    // 0xff: no stored route. Otherwise the low 6 bits are the hop count (the top bits encode hash size).
    const pathLen = rawPathLen === 0xff ? undefined : rawPathLen & 0x3f;
    const lastAdvert =
      u8.length >= 136 ? (u8[132]! | (u8[133]! << 8) | (u8[134]! << 16) | (u8[135]! << 24)) >>> 0 : undefined;
    const publicKey = bytesToHex(u8.subarray(1, 33));
    // The top two bits of the length byte give the size of each hop's hash.
    const hashSize = (rawPathLen >> 6) + 1;
    const path = Array.from({ length: pathLen ?? 0 }, (_, i) => bytesToHex(u8.subarray(36 + i * hashSize, 37 + i * hashSize)));
    return { pkHex, type, name, pathLen, lastAdvert, publicKey, path };
  }

  private encodeNusTextMessage(line: string): Uint8Array {
    const pk = hexToBytes(this.targetPkHex);
    const txtBytes = utf8Encode(line);
    const frame = new Uint8Array(13 + txtBytes.length);
    const ts = this.nextTimestamp();
    frame[0] = CMD_SEND_TXT_MSG;
    frame[1] = 0x00;
    frame[2] = 0x00;
    frame[3] = ts & 0xff;
    frame[4] = (ts >> 8) & 0xff;
    frame[5] = (ts >> 16) & 0xff;
    frame[6] = (ts >> 24) & 0xff;
    frame.set(pk.subarray(0, 6), 7);
    frame.set(txtBytes, 13);
    return frame;
  }

  /** The BBS takes a repeated timestamp for a retry and does not answer it, so each one is later. */
  private nextTimestamp(): number {
    this.lastTimestamp = Math.max(Math.floor(Date.now() / 1000), this.lastTimestamp + 1);
    return this.lastTimestamp;
  }

  private emitFrame(frame: Uint8Array): void {
    for (const cb of [...this.frameListeners]) cb(frame);
  }

  private emitLine(line: string, fromPk: string): void {
    if (fromPk !== this.targetPkHex.toLowerCase().slice(0, 12) &&
        (isSysOpReply(line, true) || isSysOpReply(line, false))) return;
    for (const cb of this.lineListeners) cb(line);
  }

  private addOrUpdateContact(c: ModemContact): void {
    const idx = this.contacts.findIndex((x) => x.pkHex === c.pkHex);
    if (idx >= 0) this.contacts[idx] = c;
    else this.contacts.push(c);
    if (!this.targetPkHex) this.targetPkHex = c.pkHex;
    for (const cb of this.contactListeners) cb(this.getContacts());
  }
}

const listModemContacts = (): Uint8Array => Uint8Array.of(MODEM_CMD_LIST_CONTACTS, MODEM_CONTACTS_FULL);

/** GATT allows one write in flight; chain them so overlapping callers queue instead of failing. */
function serializeWrites(writer: GattWriter): GattWriter {
  let chain: Promise<void> = Promise.resolve();
  return (bytes) => {
    const result = chain.then(() => writer(bytes));
    chain = result.catch(() => undefined);
    return result;
  };
}
