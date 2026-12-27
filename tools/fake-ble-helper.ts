#!/usr/bin/env bun
// Un `zbbs-ble` de mentira para probar las apps de Linux y Windows sin radio: habla su mismo protocolo y
// contesta con la BBS de demostración.  ZBBS_BLE_HELPER=$PWD/tools/fake-ble-helper.ts bun exact.mjs linux --run
import { MockTransport } from '../packages/bbs-core/index.ts';

const bbs = new MockTransport();
await bbs.connect();
const contacts = [{ pkHex: 'aabbccddeeff', name: 'ZBBS de pruebas' }, { pkHex: '112233445566', name: 'Vecino' }];
let state: 'idle' | 'picking' | 'linked' = 'idle';
let connecting = 0;
let selected = '';

const say = (line: object) => console.log(JSON.stringify(line));
const changed = () => { say({ changed: 'ble' }); say({ changed: 'ble-ready' }); };
const snapshot = () => ({
  supported: true, multipart: true, connected: state === 'linked', connectionId: state === 'linked' ? 1 : 0, mode: 'ble-nus',
  deviceName: state === 'linked' ? 'MeshCore de pruebas' : '', selectedContactPk: selected,
  selectedContactName: contacts.find((c) => c.pkHex === selected)?.name ?? '', syncingContacts: false, syncProgressText: '',
  bleTrace: '', contacts: state === 'linked' ? contacts : [], picking: state === 'picking',
  devices: state === 'picking' ? [{ id: 'uno', name: 'MeshCore de pruebas' }, { id: 'dos', name: 'ZephCore lejano' }] : [],
});

async function ask(line: string): Promise<string[]> {
  const lines: string[] = [];
  const stop = bbs.onLine((reply) => lines.push(reply));
  await bbs.sendLine(line);
  await Bun.sleep(5);
  stop();
  return lines;
}

for await (const line of console) {
  const { id, request } = JSON.parse(line);
  const answer = (value: object) => say({ id, answer: value });
  switch (request.op) {
    case 'ble_connect': state = 'picking'; connecting = id; changed(); break;
    case 'ble_pick':
      state = 'linked'; answer(snapshot()); changed(); say({ id: connecting, answer: snapshot() }); break;
    case 'ble_pick_cancel':
      state = 'idle'; say({ id: connecting, error: 'Se canceló la selección de Bluetooth.' }); changed(); answer(snapshot()); break;
    case 'ble_disconnect': state = 'idle'; selected = ''; changed(); answer(snapshot()); break;
    case 'ble_select_contact': selected = request.pkHex; changed(); answer(snapshot()); break;
    case 'ble_radio': answer(request.list ? { nodes: [] } : { frames: [] }); break;
    case 'ble_send_advert': answer({ ok: true, message: 'Anuncio enviado desde el Companion.' }); break;
    case 'ble_send_and_wait': {
      const lines = await ask(request.line);
      if (lines.length === 0) say({ id, error: `El Companion no respondió a tiempo (secuencia ${request.seq}).` });
      else answer({ ok: true, line: lines[0], ...(lines.length > 1 ? { lines } : {}) });
      break;
    }
    default: answer(snapshot());
  }
}
