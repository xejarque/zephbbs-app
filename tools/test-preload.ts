import { mock } from 'bun:test';

// Exact compiles this package's calls; under `bun test` there is no desktop host to answer them.
const reply = async () => ({ text: '{"supported":false}', error: '' });
mock.module('@zephbbs/desktop-ble', () => ({ bleStatus: reply, bleReady: reply, bleRequest: reply }));
