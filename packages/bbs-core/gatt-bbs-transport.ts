import {
  CMD_APP_START,
  CMD_GET_CONTACTS,
  CMD_GET_CONTACT_BY_KEY,
  PUSH_NEW_ADVERT,
  CMD_SEND_SELF_ADVERT,
  CMD_SEND_TXT_MSG,
  CMD_SYNC_NEXT_MSG,
  MODEM_CMD_COMPANION,
  MODEM_CMD_LIST_CONTACTS,
  MODEM_CMD_SELF_INFO,
  MODEM_CONTACTS_FULL,
  MODEM_FRAME_MAX_BYTES,
  assertLineFits,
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
  SYSOP_ROLE_PROBE,
  utf8Decode,
  utf8Encode,
} from './protocol.ts';
import {
  CMD_DEVICE_QUERY,
  CMD_GET_CHANNEL,
  CMD_GET_DEVICE_TIME,
  PACKET_CHANNEL_DATA,
  PACKET_CHANNEL_INFO,
  PACKET_DEVICE_INFO,
  PACKET_DEVICE_TIME,
  PACKET_ERROR,
  PACKET_OK,
  CompanionChannelError,
  type CompanionChannel,
  type CompanionChannelMessage,
  decodeChannelInfo,
  decodeChannelMessage,
  encodeChannelText,
} from './companion-channels.ts';
import { FRAME, RepeaterClient, RepeaterError, TXT_TYPE_CLI, type FrameLink } from './repeater.ts';
import {
  CMD_GET_COMPANION_STATS, COMPANION_STATS_SIZE, PACKET_COMPANION_STATS, type CompanionTelemetry,
  decodeCompanionIdentity, decodeCompanionStats, decodeObservedRx,
} from './companion-telemetry.ts';
import { BbsSendRefusedError, type BbsTransport, type BbsTransportStatus } from './transport.ts';

export type GattWriter = (bytes: Uint8Array) => Promise<void>;
export type GattBleMode = 'ble-modem' | 'ble-nus';

const CHANNEL_REPLY_MS = 3000;
/** Silence after which a contact dump that never said it ended stops holding back messages. */
const CONTACT_SYNC_IDLE_MS = 10000;
const CLIENT_PROTOCOL_VERSION = 3;
/** How long the modem may take to accept or refuse a line; it is a local Bluetooth round trip. */
const SEND_ACK_MS = 8000;
/** MeshCore's push for a delivered message; the modem profile uses the same code for something else. */
const PUSH_SEND_CONFIRMED = 0x82;
/** A BBS line over NUS goes on air this many times at most, the retransmissions included. */
const MAX_SENDS = 3;
const RETRY_MIN_MS = 4000;
const RETRY_MAX_MS = 20000;
/** Kept on top of the wait for the next attempt, so whoever awaits the reply is still there. */
const RETRY_MARGIN_MS = 5000;
/** A delivered line: the BBS may still have to resend a lost reply. */
const CONFIRMED_WAIT_MS = 30000;
type WriteQueue = ReturnType<typeof serializeWrites>;

/** A BBS line awaiting its delivery or its reply. */
interface BbsLine {
  line: string;
  frame: Uint8Array;
  attempt: number;
  /** One expected acknowledgement per attempt; any of them confirms the delivery. */
  acks: Set<number>;
  confirmed: boolean;
  timer?: ReturnType<typeof setTimeout>;
  /** Stops holding the write queue for the Companion's SENT. */
  release?: () => void;
}

/**
 * Platform-independent half of a BLE Companion link.
 *
 * Subclasses own device discovery, connecting and notification wiring (Web Bluetooth,
 * noble, ...). Once a GATT service is open they hand the TX-notification bytes to
 * `handleModemPacket` / `handleNusPacket` and start the session with
 * `startModemSession` / `startNusSession`, which is everything protocol-related.
 */
export abstract class GattBbsTransport implements BbsTransport, FrameLink {
  mode: GattBleMode = 'ble-modem';
  status: BbsTransportStatus = 'disconnected';
  deviceName = '';

  protected writer: GattWriter | null = null;
  private contacts: ModemContact[] = [];
  private contactsSynced = false;
  private syncingContacts = false;
  private messageWaiting = false;
  private modemCarriesCompanionFrames = false;
  requestSession = {};
  private targetPkHex = '';
  private lastTimestamp = 0;
  private lineListeners = new Set<(line: string) => void>();
  private contactListeners = new Set<(contacts: ModemContact[]) => void>();
  private frameListeners = new Set<(frame: Uint8Array) => void>();
  private channelListeners = new Set<(message: CompanionChannelMessage) => void>();
  private disconnectListeners = new Set<() => void>();
  private refusalListeners = new Set<(line: string, error: BbsSendRefusedError) => void>();
  /** Lines the modem has yet to accept or refuse, in the order it got them. */
  private unacknowledged: { line: string; at: number }[] = [];
  private stillSendingListeners = new Set<(line: string, atLeastMs: number) => void>();
  private inFlight = new Map<string, BbsLine>();
  private contactSyncTimer: ReturnType<typeof setTimeout> | undefined;
  private nusWrites: WriteQueue | null = null;
  private consumeNusReply?: (frame: Uint8Array) => boolean;
  private cancelNusReply?: () => void;
  private companion: CompanionTelemetry = { observedRx: 0 };

  abstract connect(): Promise<void>;
  abstract disconnect(): Promise<void>;

  getContacts(): ModemContact[] {
    return [...this.contacts];
  }

  getCompanionTelemetry(): Readonly<CompanionTelemetry> {
    return this.companion;
  }

  /** Local read-only BLE diagnostics. The modem tunnel doesn't expose these commands. */
  async refreshCompanionTelemetry(): Promise<void> {
    if (this.mode !== 'ble-nus' || this.status !== 'connected') return;
    const queue = this.channelQueue();
    for (const type of [0, 1, 2] as const) {
      try {
        const reply = await this.channelCommand(queue, (write) => this.nusReply(write,
          Uint8Array.of(CMD_GET_COMPANION_STATS, type),
          (packet) => packet[0] === PACKET_COMPANION_STATS && packet[1] === type && packet.length >= COMPANION_STATS_SIZE[type]));
        Object.assign(this.companion, decodeCompanionStats(reply));
      } catch {
        // Older firmware may lack local diagnostics. Keep the passive data.
        return;
      }
    }
  }

  getTargetContact(): string {
    return this.targetPkHex;
  }

  setTargetContact(pkHex: string): void {
    this.cancelLines();
    this.requestSession = {};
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

  onChannelMessage(cb: (message: CompanionChannelMessage) => void): () => void {
    this.channelListeners.add(cb);
    return () => this.channelListeners.delete(cb);
  }

  onDisconnect(cb: () => void): () => void {
    this.disconnectListeners.add(cb);
    return () => this.disconnectListeners.delete(cb);
  }

  onSendRefused(cb: (line: string, error: BbsSendRefusedError) => void): () => void {
    this.refusalListeners.add(cb);
    return () => this.refusalListeners.delete(cb);
  }

  get retransmits(): boolean {
    return this.mode === 'ble-nus';
  }

  onStillSending(cb: (line: string, atLeastMs: number) => void): () => void {
    this.stillSendingListeners.add(cb);
    return () => this.stillSendingListeners.delete(cb);
  }

  cancelLine(line: string): void {
    const sent = this.inFlight.get(line);
    if (!sent) return;
    this.inFlight.delete(line);
    clearTimeout(sent.timer);
    sent.release?.();
  }

  async listChannels(): Promise<CompanionChannel[]> {
    const queue = this.channelQueue();
    const info = await this.channelCommand(queue, (write) => this.nusReply(write,
      Uint8Array.of(CMD_DEVICE_QUERY, CLIENT_PROTOCOL_VERSION),
      (frame) => frame[0] === PACKET_DEVICE_INFO && frame.length >= 4));
    const channels: CompanionChannel[] = [];
    for (let slot = 0; slot < info[3]!; slot++) {
      const frame = await this.channelCommand(queue, (write) => this.nusReply(write,
        Uint8Array.of(CMD_GET_CHANNEL, slot),
        (reply) => reply[0] === PACKET_CHANNEL_INFO && reply[1] === slot && reply.length >= 34));
      const channel = decodeChannelInfo(frame);
      if (channel) channels.push(channel);
    }
    return channels;
  }

  /** The Companion's OK confirms acceptance for transmission, not delivery to any receiver. */
  async sendChannelText(channel: number, text: string): Promise<number> {
    const queue = this.channelQueue();
    const frame = encodeChannelText(channel, 0, text);
    return this.channelCommand(queue, async (write) => {
      await this.settleEarlierWrites(write);
      const timestamp = this.nextTimestamp();
      new DataView(frame.buffer).setUint32(3, timestamp, true);
      const reply = await this.nusReply(write, frame,
        (response) => (response[0] === PACKET_OK && response.length === 1) || response[0] === PACKET_ERROR,
        'unconfirmed');
      if (reply[0] === PACKET_ERROR) throw new CompanionChannelError('refused');
      return timestamp;
    });
  }

  /**
   * Earlier writes may also produce an untagged OK/SENT/ERROR. A typed, ordered
   * response puts those behind us, and the write queue holds other callers.
   */
  private async settleEarlierWrites(write: GattWriter): Promise<void> {
    await this.nusReply(write, Uint8Array.of(CMD_GET_DEVICE_TIME),
      (reply) => reply[0] === PACKET_DEVICE_TIME && reply.length >= 5);
  }

  /** Only the main link mixes the answers of every command; the modem has the repeater's to itself. */
  get sendRequest(): FrameLink['sendRequest'] {
    if (this.mode !== 'ble-nus' || this.status !== 'connected') return undefined;
    return (frame) => this.channelCommand(this.channelQueue(), async (write) => {
      await this.settleEarlierWrites(write);
      return this.nusReply(write, frame,
        (reply) => (reply[0] === FRAME.SENT && reply.length >= 10) || reply[0] === FRAME.ERR);
    }).catch((error: unknown) => {
      if (error instanceof CompanionChannelError && error.reason === 'timeout') throw new RepeaterError('timeout');
      throw error;
    });
  }

  private channelQueue(): WriteQueue {
    if (this.mode !== 'ble-nus') throw new CompanionChannelError('main-link');
    if (!this.nusWrites || this.status !== 'connected') throw new CompanionChannelError('disconnected');
    return this.nusWrites;
  }

  private channelCommand<T>(queue: WriteQueue, command: (write: GattWriter) => Promise<T>): Promise<T> {
    return queue.run((write) => {
      if (queue !== this.channelQueue()) throw new CompanionChannelError('disconnected');
      return command(write);
    });
  }

  private nusReply(
    write: GattWriter,
    command: Uint8Array,
    matches: (frame: Uint8Array) => boolean,
    failure: 'timeout' | 'unconfirmed' = 'timeout',
  ): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      let written = false;
      let response: Uint8Array | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (settle: () => void) => {
        if (this.consumeNusReply !== consume) return;
        this.consumeNusReply = undefined;
        this.cancelNusReply = undefined;
        clearTimeout(timer);
        settle();
      };
      const consume = (frame: Uint8Array) => {
        if (!matches(frame)) return false;
        response = frame;
        if (written) finish(() => resolve(frame));
        return true;
      };
      this.consumeNusReply = consume;
      this.cancelNusReply = () => finish(() => reject(new CompanionChannelError(
        failure === 'unconfirmed' ? 'unconfirmed' : 'disconnected')));
      write(command).then(() => {
        if (this.consumeNusReply !== consume) return;
        written = true;
        if (response) finish(() => resolve(response!));
        else timer = setTimeout(() => finish(() => reject(new CompanionChannelError(failure))), CHANNEL_REPLY_MS);
      }, this.cancelNusReply);
    });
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
    assertLineFits(line);
    if (this.mode === 'ble-modem') {
      const sent = { line, at: Date.now() };
      this.unacknowledged.push(sent);
      try {
        await this.writer(encodeModemSendDm(this.targetPkHex, line));
      } catch (error) {
        const at = this.unacknowledged.indexOf(sent);
        if (at >= 0) this.unacknowledged.splice(at, 1);
        throw error;
      }
      return;
    }
    if (line.startsWith('@B1:') || line.startsWith('/sys ')) return this.sendBbsLine(line);
    await this.writer(this.encodeNusTextMessage(line));
  }

  private sendBbsLine(line: string): Promise<void> {
    this.cancelLine(line);
    const sent: BbsLine = { line, frame: this.encodeNusTextMessage(line), attempt: 0, acks: new Set(), confirmed: false };
    this.inFlight.set(line, sent);
    return this.transmit(sent).catch((error: unknown) => {
      if (this.inFlight.get(line) === sent) this.cancelLine(line);
      throw error;
    });
  }

  /** Resolves once written; the write queue stays held until the Companion says what it did with the line. */
  private transmit(sent: BbsLine): Promise<void> {
    return new Promise((written, failed) => {
      this.channelCommand(this.channelQueue(), async (write) => {
        const current = () => this.inFlight.get(sent.line) === sent;
        // A retransmission nobody waits for any more, or already confirmed, stays off the air.
        if (sent.attempt > 0 && (sent.confirmed || !current())) return;
        const frame = sent.frame.slice();
        frame[2] = sent.attempt;
        let writing: Promise<void> | undefined;
        let fenced = false;
        const reply = this.nusReply(() => {
          writing = write(Uint8Array.of(CMD_GET_DEVICE_TIME)).then(() => write(frame));
          writing.then(written, failed);
          return writing;
        }, frame, (response) => {
          // Earlier writes are answered before the time is: what follows it is this line's.
          if (response[0] === PACKET_DEVICE_TIME && response.length >= 5) fenced = true;
          const mine = fenced && ((response[0] === FRAME.SENT && response.length >= 10) || response[0] === FRAME.ERR);
          if (mine) this.lineSent(sent, response);
          return mine;
        });
        if (current()) sent.release = this.cancelNusReply;
        else this.cancelNusReply?.();
        await reply.catch(() => undefined);
        await writing;
      }).then(written, failed);
    });
  }

  private lineSent(sent: BbsLine, response: Uint8Array): void {
    if (response[0] !== FRAME.SENT || this.inFlight.get(sent.line) !== sent) return;
    const view = new DataView(response.buffer, response.byteOffset);
    sent.acks.add(view.getUint32(2, true));
    if (sent.confirmed) return;
    const wait = Math.min(RETRY_MAX_MS, Math.max(RETRY_MIN_MS, view.getUint32(6, true)));
    // The last send also gets the whole estimate before anyone gives up.
    this.keepWaiting(sent, wait + RETRY_MARGIN_MS);
    if (sent.attempt + 1 >= MAX_SENDS) return;
    clearTimeout(sent.timer);
    sent.timer = setTimeout(() => this.retransmit(sent), wait);
  }

  /** Same timestamp, so the BBS only acknowledges it again if it already ran the command. */
  private retransmit(sent: BbsLine): void {
    if (this.inFlight.get(sent.line) !== sent || this.status !== 'connected') return;
    sent.attempt++;
    this.keepWaiting(sent, 0);
    void this.transmit(sent).catch(() => undefined);
  }

  private confirmDelivery(ack: number): void {
    for (const sent of this.inFlight.values()) {
      if (sent.confirmed || !sent.acks.has(ack)) continue;
      sent.confirmed = true;
      clearTimeout(sent.timer);
      this.keepWaiting(sent, CONFIRMED_WAIT_MS);
    }
  }

  private keepWaiting(sent: BbsLine, atLeastMs: number): void {
    for (const listener of [...this.stillSendingListeners]) listener(sent.line, atLeastMs);
  }

  private cancelLines(): void {
    for (const line of [...this.inFlight.keys()]) this.cancelLine(line);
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

  private room?: { key: string; writable: boolean; messages: { author: string; text: string }[] };

  roomMessages(key: string) {
    return this.room?.key === key ? this.room.messages.slice() : undefined;
  }

  async enterRoom(key: string, password: string): Promise<boolean> {
    const contact = this.contacts.find((c) => c.type === 3 && c.pkHex === key);
    if (this.mode !== 'ble-nus' || !contact?.publicKey || utf8Encode(password).length > 15) {
      throw new Error('Selecciona una sala por NUS y usa como máximo 15 bytes de contraseña.');
    }
    const session = { key, writable: false, messages: [] };
    this.room = session;
    const client = new RepeaterClient(this, contact.publicKey);
    try {
      await client.login(password);
      if (this.room !== session) throw new Error('Cambió la conexión.');
      session.writable = client.permissions >= 2;
      return session.writable;
    } catch (error) {
      if (this.room === session) this.room = undefined;
      throw error;
    }
  }

  async postRoom(key: string, text: string): Promise<void> {
    const room = this.room;
    if (!room?.writable || room.key !== key || this.mode !== 'ble-nus') throw new Error('Sin permiso de escritura en la sala.');
    if (!text.trim() || utf8Encode(text).length > 140) throw new Error('Mensaje vacío o demasiado largo.');
    await this.sendFrame(this.encodeNusTextMessage(text, key));
  }

  /** The chosen contact stays: whoever links another Companion clears it with setTargetContact(''). */
  protected resetSession(): void {
    this.cancelLines();
    clearTimeout(this.contactSyncTimer);
    this.unacknowledged = [];
    this.room = undefined;
    this.companion = { observedRx: 0 };
    this.contacts = [];
    this.requestSession = {};
    this.contactsSynced = false;
    this.syncingContacts = false;
    this.messageWaiting = false;
    this.modemCarriesCompanionFrames = false;
  }

  protected clearLink(): void {
    this.room = undefined;
    const wasOpen = this.writer !== null;
    this.writer = null;
    this.nusWrites = null;
    this.status = 'disconnected';
    this.requestSession = {};
    this.unacknowledged = [];
    clearTimeout(this.contactSyncTimer);
    this.cancelLines();
    this.cancelNusReply?.();
    if (wasOpen) for (const listener of this.disconnectListeners) listener();
  }

  protected async startModemSession(writer: GattWriter): Promise<void> {
    this.writer = serializeWrites(writer).write;
    this.mode = 'ble-modem';
    this.status = 'connected';
    await this.writer(new Uint8Array([MODEM_CMD_SELF_INFO]));
    await this.writer(listModemContacts());
  }

  protected async startNusSession(writer: GattWriter): Promise<void> {
    this.nusWrites = serializeWrites(writer);
    this.writer = this.nusWrites.write;
    this.mode = 'ble-nus';
    this.status = 'connected';
    await this.writer(new Uint8Array([CMD_APP_START, CLIENT_PROTOCOL_VERSION, 0, 0, 0, 0, 0, 0x5a]));
  }

  protected handleModemPacket(u8: Uint8Array): void {
    const ev = decodeModemEvent(u8);
    if (ev.type === 'self') {
      this.modemCarriesCompanionFrames = ev.carriesCompanionFrames;
      this.companion.name = ev.name;
    } else if (ev.type === 'companion') {
      this.handleModemCompanionFrame(ev.frame);
    } else if (ev.type === 'contacts') {
      for (const c of ev.contacts) this.addOrUpdateContact(c);
      this.contactsSynced ||= ev.done;
    } else if (ev.type === 'sendAck') {
      // The modem answers at once: an older line lost its notice and must not take this one.
      while (this.unacknowledged.length && Date.now() - this.unacknowledged[0]!.at > SEND_ACK_MS) this.unacknowledged.shift();
      const line = this.unacknowledged.shift()?.line;
      if (line !== undefined && ev.status !== 0) {
        const error = new BbsSendRefusedError(ev.status);
        for (const listener of [...this.refusalListeners]) listener(line, error);
      }
    } else if (ev.type === 'rxDm') {
      // An answered line was accepted, even if that notice got lost.
      const answered = this.unacknowledged.findIndex(({ line }) => line.split(':')[2] === ev.text.split(':')[2]);
      if (ev.text.startsWith('@B1:') && answered >= 0) this.unacknowledged.splice(0, answered + 1);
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
    if (this.consumeNusReply?.(u8)) return;
    this.emitFrame(u8);
    const code = u8[0]!;
    const rx = decodeObservedRx(u8);
    if (rx) Object.assign(this.companion, rx, { observedRx: this.companion.observedRx + 1 });
    if (code === PACKET_SELF_INFO) {
      Object.assign(this.companion, decodeCompanionIdentity(u8));
      this.syncingContacts = true;
      this.awaitContacts();
      void this.writer?.(new Uint8Array([CMD_GET_CONTACTS])).catch(() => this.endContactSync());
    } else if (code === PUSH_NEW_ADVERT && u8.length >= 132 && !this.syncingContacts) {
      // NEW_ADVERT can describe a contact rejected by the Companion's auto-add policy.
      const c = this.decodeNusContact(u8);
      if (c.type === 3 || (c.type === 1 && /zbbs/i.test(c.name))) {
        void this.sendFrame(Uint8Array.of(CMD_GET_CONTACT_BY_KEY, ...u8.subarray(1, 33))).catch(() => {});
      }
    } else if (code === PACKET_CONTACT && u8.length >= 132) {
      if (this.syncingContacts) this.awaitContacts();
      this.addOrUpdateContact(this.decodeNusContact(u8));
    } else if (code === PACKET_CONTACT_END) {
      this.endContactSync();
      this.contactsSynced = true;
    } else if (code === PACKET_CHANNEL_MSG_V3 || code === PACKET_CHANNEL_MSG_V2) {
      const message = decodeChannelMessage(u8);
      if (message) for (const listener of [...this.channelListeners]) listener(message);
      this.drainNextMessage();
    } else if (code === PUSH_SEND_CONFIRMED && u8.length >= 5) {
      this.confirmDelivery(new DataView(u8.buffer, u8.byteOffset).getUint32(1, true));
    } else if (code === PUSH_MSG_WAITING || code === PACKET_CHANNEL_DATA) {
      this.drainNextMessage();
    } else if (code === PACKET_CONTACT_MSG_V3 || code === PACKET_CONTACT_MSG_V2) {
      const keyOffset = code === PACKET_CONTACT_MSG_V3 ? 4 : 1;
      const textOffset = keyOffset + 12;
      const isCliReply = u8[keyOffset + 7] === TXT_TYPE_CLI;
      if (u8[keyOffset + 7] === 2) {
        const room = this.room;
        if (room && u8.length > textOffset + 4 && bytesToHex(u8.subarray(keyOffset, keyOffset + 6)) === room.key) {
          const author = bytesToHex(u8.subarray(textOffset, textOffset + 4));
          room.messages.unshift({ author, text: utf8Decode(u8.subarray(textOffset + 4)) });
          if (room.messages.length > 100) room.messages.pop();
        }
      } else if (u8.length > textOffset && !isCliReply) {
        this.emitLine(utf8Decode(u8.subarray(textOffset)), bytesToHex(u8.subarray(keyOffset, keyOffset + 6)));
      }
      this.drainNextMessage();
    }
  }

  private awaitContacts(): void {
    clearTimeout(this.contactSyncTimer);
    this.contactSyncTimer = setTimeout(() => this.endContactSync(), CONTACT_SYNC_IDLE_MS);
  }

  private endContactSync(): void {
    clearTimeout(this.contactSyncTimer);
    this.syncingContacts = false;
    const backlogUnread = !this.contactsSynced && this.channelListeners.size > 0;
    if (backlogUnread || this.messageWaiting) this.drainNextMessage();
  }

  private drainNextMessage(): void {
    if (this.syncingContacts) {
      this.messageWaiting = true;
      return;
    }
    this.messageWaiting = false;
    void this.writer?.(new Uint8Array([CMD_SYNC_NEXT_MSG])).catch(() => undefined);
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

  private encodeNusTextMessage(line: string, target = this.targetPkHex): Uint8Array {
    const pk = hexToBytes(target);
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
        (line.startsWith('@B1:') || isSysOpReply(line, true) || isSysOpReply(line, false))) return;
    // A reply ends the retransmissions of its line, even before the reply is whole.
    const at = line.indexOf('@B1:');
    const seq = at < 0 ? undefined : line.slice(at).split(':')[2];
    for (const sent of [...this.inFlight.keys()]) {
      if (sent.startsWith('@B1:') ? seq === sent.split(':')[2] : isSysOpReply(line, sent === SYSOP_ROLE_PROBE)) {
        this.cancelLine(sent);
      }
    }
    for (const cb of this.lineListeners) cb(line);
  }

  private addOrUpdateContact(c: ModemContact): void {
    const idx = this.contacts.findIndex((x) => x.pkHex === c.pkHex);
    if (idx >= 0) this.contacts[idx] = c;
    else this.contacts.push(c);
    for (const cb of this.contactListeners) cb(this.getContacts());
  }
}

const listModemContacts = (): Uint8Array => Uint8Array.of(MODEM_CMD_LIST_CONTACTS, MODEM_CONTACTS_FULL);

/** GATT allows one write in flight; chain them so overlapping callers queue instead of failing. */
function serializeWrites(writer: GattWriter) {
  let chain: Promise<void> = Promise.resolve();
  function run<T>(operation: (write: GattWriter) => Promise<T>): Promise<T> {
    const result = chain.then(() => operation(writer));
    chain = result.then(() => undefined, () => undefined);
    return result;
  }
  return { run, write: (bytes: Uint8Array): Promise<void> => run((send) => send(bytes)) };
}
