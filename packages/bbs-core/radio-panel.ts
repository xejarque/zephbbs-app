import { bytesToHex, hexToBytes, utf8Decode, utf8Encode } from './protocol.ts';
import { RepeaterClient, type FrameLink } from './repeater.ts';

type Invoke = (request: Record<string, unknown>) => Promise<Record<string, unknown>>;
type Listener = (frame: Uint8Array) => void;

export class RadioPanel implements FrameLink {
  private listener?: Listener;
  private room = '';
  private writable = false;
  private messages: string[] = [];
  private busy = false;
  private lastTime = 0;
  private nodes = new Set<string>();

  constructor(private readonly invoke: Invoke, private readonly connectionId: number) {}

  private call(request: Record<string, unknown>) {
    return this.invoke({ op: 'ble_radio', connectionId: this.connectionId, ...request });
  }

  async list() {
    const { nodes } = await this.call({ list: true });
    const keys = Array.isArray(nodes) ? nodes.filter((k): k is string => typeof k === 'string' && /^[23][a-f0-9]{64}$/.test(k)) : [];
    this.nodes = new Set(keys);
    return keys;
  }

  onFrame(cb: Listener) {
    this.listener = cb;
    return () => { if (this.listener === cb) this.listener = undefined; };
  }

  private async drain() {
    const { frames } = await this.call({});
    if (!Array.isArray(frames)) throw new Error('No hay respuesta del Companion.');
    for (const raw of frames) {
      const frame = hexToBytes(String(raw));
      const offset = frame[0] === 7 ? 1 : frame[0] === 16 ? 4 : -1;
      if (this.room && offset > 0 && frame[offset + 7] === 2 && frame.length > offset + 16 &&
          bytesToHex(frame.slice(offset, offset + 6)) === this.room.slice(1, 13)) {
        const author = bytesToHex(frame.slice(offset + 12, offset + 16));
        this.messages.unshift(author + ' · ' + utf8Decode(frame.slice(offset + 16)));
        this.messages.length = Math.min(100, this.messages.length);
      }
      this.listener?.(frame);
    }
  }

  async sendFrame(frame: Uint8Array) {
    const listener = this.listener;
    await this.call({ frame: Array.from(frame) });
    while (listener && this.listener === listener) {
      await new Promise(resolve => setTimeout(resolve, 300));
      if (this.listener === listener) await this.drain();
    }
  }

  async run(id: string, operation: string, draft: string, names: Map<string, string>) {
    if (this.busy || !this.nodes.has(id)) throw new Error('Vuelve a elegir el contacto.');
    this.busy = true;
    try {
      if (operation === 'send' || operation === 'read') {
        if (this.room !== id) throw new Error('Entra en la sala primero.');
        if (operation === 'send') {
          const text = utf8Encode(draft.trim());
          if (!this.writable) throw new Error('Sala de solo lectura.');
          if (!text.length || text.length > 140) throw new Error('Usa entre 1 y 140 bytes.');
          this.lastTime = Math.max(this.lastTime + 1, Math.floor(Date.now() / 1000));
          const frame = new Uint8Array(13 + text.length);
          frame[0] = 2;
          new DataView(frame.buffer).setUint32(3, this.lastTime, true);
          frame.set(hexToBytes(id.slice(1, 13)), 7);
          frame.set(text, 13);
          await this.sendFrame(frame);
          this.messages.unshift('Yo · ' + draft.trim());
          this.messages.length = Math.min(this.messages.length, 100);
        }
        await this.drain();
      } else {
        if (utf8Encode(draft).length > 15) throw new Error('La contraseña admite hasta 15 bytes.');
        if (id[0] === '3' ? operation !== 'join' : !['mc', 'mt'].includes(operation)) throw new Error('Operación no disponible.');
        this.room = '';
        this.writable = false;
        this.messages = [];
        const client = new RepeaterClient(this, id.slice(1));
        if (operation === 'join') this.room = id;
        const access = await client.login(draft);
        if (operation === 'mc') {
          const rows = await client.neighbours();
          return 'MeshCore\n' + (rows.map(n => (names.get(n.keyPrefix) || n.keyPrefix) + ' · ' + n.snrDb + ' dB · ' + n.heardSecsAgo + ' s').join('\n') || 'Sin vecinos.');
        }
        if (operation === 'mt') {
          if (access !== 'admin') throw new Error('Meshtastic requiere acceso de administrador al repetidor.');
          const pages: string[] = [];
          for (let page = 1; page <= 4; page++) {
            const reply = (await client.run('mt.neighbors ' + page)).trim();
            if (reply === 'Meshtastic neighbors: -none-') return 'Meshtastic · Sin vecinos.';
            const [header, ...lines] = reply.split(/\r?\n/);
            const match = /^Meshtastic neighbors \(\d+\) (\d+)\/(\d+)$/.exec(header || '');
            if (!match || Number(match[1]) !== page || Number(match[2]) > 4) throw new Error('Respuesta de vecinos no válida.');
            pages.push(...lines);
            if (page === Number(match[2])) break;
          }
          return 'Meshtastic\n' + pages.join('\n');
        }
        this.writable = client.permissions >= 2;
      }
      return (this.writable ? 'Sala · escritura' : 'Sala · solo lectura') + '\n' + (this.messages.join('\n') || 'Sin mensajes.');
    } catch (e) {
      if (operation === 'join') this.room = '';
      throw e;
    } finally { this.busy = false; }
  }
}
