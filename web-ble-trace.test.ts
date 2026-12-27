import { expect, test } from 'bun:test';
import { later } from './modules/web/index.js';

const encoder = new TextEncoder();
const encode = (text: string) => encoder.encode(text);
const fakeKey = [0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc];
const fakeKeyHex = '123456789abc';

for (const { event, opcode, header, status, noise } of [
  { event: 'DM', opcode: 0x83, header: 13, status: 'OK', noise: ['@B1:ESTADO_FICTICIO:8:mensaje'] },
  { event: 'V2', opcode: 0x07, header: 13, status: 'ERR', noise: ['@B1:OK:SECUENCIA_FICTICIA:mensaje'] },
  { event: 'V3', opcode: 0x10, header: 16, status: 'OK', noise: ['Mensaje ficticio ñ', '@B1:OK:987654:mensaje'] },
]) {
  test(`la traza BLE oculta los contenidos de ${event} sin alterar el envío ni la respuesta`, async () => {
    const modem = event === 'DM';
    const writes: Uint8Array[] = [];
    let listener: (event: { target: { value: DataView } }) => void = () => {
      throw new Error('Falta el suscriptor BLE simulado');
    };
    const emit = (packet: Uint8Array) =>
      listener({ target: { value: new DataView(packet.buffer, packet.byteOffset, packet.byteLength) } });
    const emitText = (text: string, sender: number[] = fakeKey) => {
      const bytes = encode(text);
      const packet = new Uint8Array(header + bytes.length);
      packet[0] = opcode;
      packet.set(sender, event === "V3" ? 4 : 1);
      if (modem) packet[12] = bytes.length;
      packet.set(bytes, header);
      emit(packet);
    };
    const response = `@B1:${status}:7:1/1:respuesta ficticia ñ:fin`;
    const prefix = modem ? '' : 'Remitente ficticio: ';
    const rx = {
      async writeValue(packet: Uint8Array) {
        writes.push(packet.slice());
        if (packet[0] !== 0x02) return;
        if (modem) emit(Uint8Array.of(0x82, 0));
        const sent = new TextDecoder().decode(packet.subarray(modem ? 8 : 13));
        if (sent === '/sys poll') {
          emitText('SysOp OK.');
          emitText('Solo SysOp.', [1, 2, 3, 4, 5, 6]);
          emitText('Encuesta u opcion invalida.');
          return;
        }
        if (sent === '/sys del 2 17') {
          emitText('Encuesta u opcion invalida.');
          emitText('SysOp only.', [1, 2, 3, 4, 5, 6]);
          emitText('SysOp OK.');
          return;
        }
        for (const text of noise) emitText(text);
        emitText(prefix + response);
      },
    };
    const tx = {
      async startNotifications() {},
      addEventListener(_name: string, callback: typeof listener) { listener = callback; },
    };
    const server = {
      async getPrimaryService(uuid: string) {
        if (!modem && uuid.startsWith('7a657068')) throw new Error('Solo NUS simulado');
        return {
          async getCharacteristic(uuid: string) {
            return /^(7a657068-6262-5301|6e400002)/.test(uuid) ? rx : tx;
          },
        };
      },
    };
    const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        bluetooth: {
          async requestDevice() {
            return { name: 'Dispositivo ficticio', gatt: { async connect() { return server; } } };
          },
        },
      },
    });

    try {
      await later({ op: 'ble_connect' });
      const safe = ['CONNECT'];
      if (modem) {
        emit(Uint8Array.of(0x81, 1, 0));
      } else {
        emit(Uint8Array.of(0x05));
        emit(Uint8Array.of(0x04));
        emit(Uint8Array.of(0x83));
        const advert = new Uint8Array(148);
        advert[0] = 0x8a;
        advert.set(fakeKey, 1);
        advert[33] = 1;
        advert.set(encode('Test ZBBS'), 100);
        emit(advert);
        await Bun.sleep(0);
        expect(writes.some(packet => packet[0] === 0x1e && packet.length === 33)).toBe(true);
        expect((await later({ op: 'ble_status' })).contacts.length).toBe(0);
        advert[0] = 3;
        emit(advert);
        const discovered = await later({ op: 'ble_status' });
        expect(discovered.contacts[0].name).toBe('Test ZBBS');
        expect(discovered.selectedContactPk).toBe('');
        safe.push('RX SELF (1B)', 'RX CONTACTS_END (0)', 'RX 0x83 MSG_WAIT', 'TX SYNC_NEXT');
      }
      const selected = await later({ op: 'ble_select_contact', pkHex: fakeKeyHex });
      expect(selected.bleTrace).toBe(safe.join(' | '));

      // Entirely synthetic wire input; this test does not implement PASS.
      const secret = '@B1:PASS:7:CLAVE_FICTICIA_ñ';
      const line = secret + (modem ? 'x'.repeat(255 - encode(secret).length) : '');
      const wire = encode(line);
      if (modem) {
        // One byte more does not fit the frame's length byte: refused whole, never cut.
        await expect(later({ op: 'ble_send_and_wait', line: line + 'x', seq: 7, timeoutMs: 2000 }))
          .rejects.toThrow('La trama BBS es demasiado larga.');
        expect(writes.some((packet) => packet[0] === 0x02)).toBe(false);
      }
      expect(await later({ op: 'ble_send_and_wait', line, seq: 7, timeoutMs: 2000 }))
        .toEqual({ ok: true, line: response });
      const sent = writes.find((packet) => packet[0] === 0x02)!;
      expect([...sent.subarray(modem ? 1 : 7, modem ? 7 : 13)]).toEqual(fakeKey);
      expect([...sent.subarray(modem ? 8 : 13)]).toEqual([...wire]);
      if (modem) expect(sent[7]).toBe(wire.length);

      const expected = [...safe, `TX B1 (${wire.length}B)`];
      if (modem) expected.push('RX ACK st=0');
      expected.push(...noise.map((text) => `RX ${event} (${encode(text).length}B)`));
      expected.push(`RX ${event} B1 ${status} seq=7 (${encode(prefix + response).length}B)`);
      expect((await later({ op: 'ble_status' })).bleTrace).toBe(expected.slice(-6).join(' | '));

      const request = { op: 'ble_send_and_wait', timeoutMs: 2000, expectedContactPk: fakeKeyHex };
      expect(await later({ ...request, line: '/sys poll', seq: -1 }))
        .toEqual({ ok: true, line: 'Encuesta u opcion invalida.' });
      expect(await later({ ...request, line: '/sys del 2 17', seq: 0 }))
        .toEqual({ ok: true, line: 'SysOp OK.' });
      const deletion = writes.filter((packet) => packet[0] === 0x02).at(-1)!;
      if (!modem) {
        const times = writes.filter(packet => packet[0] === 0x02)
          .map(packet => new DataView(packet.buffer, packet.byteOffset).getUint32(3, true));
        expect(times[1]!).toBeGreaterThan(times[0]!);
        expect(times[2]!).toBeGreaterThan(times[1]!);
      }
      expect(new TextDecoder().decode(deletion.subarray(modem ? 8 : 13))).toBe('/sys del 2 17');
      if (!modem) {
        const { connectionId } = await later({ op: 'ble_status' });
        const radio = { op: 'ble_radio', connectionId };
        const key = new Uint8Array(32).fill(10);
        const contact = new Uint8Array(148);
        contact[0] = 3;
        contact.set(key, 1);
        contact[33] = 3;
        contact.set(encode('Room'), 100);
        emit(contact);
        expect((await later({ ...radio, list: true })).nodes).toEqual(['3' + '0a'.repeat(32)]);
        await later({ ...radio, frame: [26, ...key] });
        emitText('private');
        emit(Uint8Array.of(0x85, 0, ...fakeKey));
        expect((await later(radio)).frames).toEqual(['8500' + fakeKeyHex]);
        expect((await later(radio)).frames).toEqual([]);
        await expect(later({ ...radio, connectionId: -1 })).rejects.toThrow();
      }
    } finally {
      await later({ op: 'ble_disconnect' });
      if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator);
      else Reflect.deleteProperty(globalThis, 'navigator');
    }
  });
}
