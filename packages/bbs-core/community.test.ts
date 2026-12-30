import { expect, test } from 'bun:test';
import { BbsClient } from './client.ts';
import { BbsCommunity } from './community.ts';
import type { BbsTransport } from './transport.ts';

function scriptedBbs(...steps: ReadonlyArray<readonly [string, string]>): BbsCommunity {
  let index = 0;
  let receive: (line: string) => void = () => {};
  const transport: BbsTransport = {
    mode: 'scripted',
    status: 'connected',
    async connect() {},
    async disconnect() {},
    onLine(callback) {
      receive = callback;
      return () => { receive = () => {}; };
    },
    async sendLine(line) {
      const [expected, reply] = steps[index++]!;
      const seq = String(index);
      expect(line).toBe(expected.replace('{seq}', seq));
      receive(reply.replace('{seq}', seq));
    },
  };
  return new BbsCommunity(new BbsClient(transport));
}

test('reads wall pages and publishes a wall entry using the firmware wire format', async () => {
  const bbs = scriptedBbs(
    ['@B1:LIST:{seq}:wall:1:full', '@B1:OK:{seq}:1/4:42@EA3ABC:Hola: ¿todo bien?|41@EA8XYZ:73'],
    ['@B1:WALL_POST:{seq}:Hola a todos', '@B1:OK:{seq}:1/1:id=43'],
  );
  expect(await bbs.listWall()).toEqual({
    page: 1,
    totalPages: 2,
    entries: [
      { id: 42, author: 'EA3ABC', text: 'Hola: ¿todo bien?' },
      { id: 41, author: 'EA8XYZ', text: '73' },
    ],
  });
  expect(await bbs.postWall('  Hola a todos  ')).toBe(43);
});

test('reads current poll results, submits a vote and surfaces firmware rejection', async () => {
  const bbs = scriptedBbs(
    ['@B1:LIST:{seq}:polls:1:full', '@B1:OK:{seq}:1/2:5:¿Cuándo?:1=Sábado, tarde(2),2=Domingo(4)'],
    ['@B1:POLL_VOTE:{seq}:5:2', '@B1:OK:{seq}:1/1:voted'],
    ['@B1:POLL_VOTE:{seq}:5:2', '@B1:ERR:{seq}:0/0:DUP_OR_CLOSED'],
    ['@B1:LIST:{seq}:polls:1:full', '@B1:OK:{seq}:1/1:'],
  );
  expect(await bbs.latestPoll()).toEqual({
    id: 5,
    question: '¿Cuándo?',
    options: [
      { id: 1, label: 'Sábado, tarde', votes: 2 },
      { id: 2, label: 'Domingo', votes: 4 },
    ],
  });
  expect(await bbs.vote(5, 2)).toBeUndefined();
  await expect(bbs.vote(5, 2)).rejects.toMatchObject({
    code: 'DUP_OR_CLOSED',
    message: 'Ya votaste o la encuesta está cerrada.',
  });
  expect(await bbs.latestPoll()).toBeNull();
});

test('updates each profile field using the matching firmware command', async () => {
  const bbs = scriptedBbs(
    ['@B1:PROFILE:{seq}:nick:EA3ABC', '@B1:OK:{seq}:1/1:EA3ABC'],
    ['@B1:PROFILE:{seq}:bio:Radioafición', '@B1:OK:{seq}:1/1:bio'],
    ['@B1:PROFILE:{seq}:lang:es', '@B1:OK:{seq}:1/1:es'],
    ['@B1:PROFILE:{seq}:notify:on', '@B1:OK:{seq}:1/1:on'],
  );
  expect(await bbs.updateProfile('nick', 'EA3ABC')).toBe('EA3ABC');
  expect(await bbs.updateProfile('bio', 'Radioafición')).toBe('bio');
  expect(await bbs.updateProfile('lang', 'es')).toBe('es');
  expect(await bbs.updateProfile('notify', 'on')).toBe('on');
});
