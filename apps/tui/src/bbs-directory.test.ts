import { beforeAll, describe, expect, test } from 'bun:test';
import { describeAge, rankContacts } from './bbs-directory.ts';
import { setLocale } from './i18n.ts';

const chat = (name: string, pathLen?: number, lastAdvert?: number) => ({ pkHex: name, type: 1, name, pathLen, lastAdvert });
const names = (contacts: ReturnType<typeof rankContacts>) => contacts.map((c) => c.name);

describe('rankContacts', () => {
  test('firmware BBS adverts and ZBBS labels both qualify', () => {
    const contacts = [chat('2FCG BASE V4 BBS', 0), chat('ZBBS V4.3 BBS'), chat('ZBBS-Hill', 2)];
    expect(names(rankContacts(contacts))).toEqual(['2FCG BASE V4 BBS', 'ZBBS-Hill', 'ZBBS V4.3 BBS']);
  });

  test('read-only and private BBS adverts are discoverable', () => {
    const contacts = [chat('Casa BBS [RO]'), chat('Club BBS [Priv]'), chat('notbbs')];
    expect(names(rankContacts(contacts))).toEqual(['Casa BBS [RO]', 'Club BBS [Priv]']);
  });

  test('the repeater hosting a BBS is not a BBS, even when asked for by name', () => {
    const contacts = [{ ...chat('ZBBS V4.3', 0), type: 2 }, chat('ZBBS V4.3 BBS', 0)];
    expect(names(rankContacts(contacts))).toEqual(['ZBBS V4.3 BBS']);
    expect(names(rankContacts(contacts, 'zbbs v4.3'))).toEqual(['ZBBS V4.3 BBS']);
  });

  test('Meshtastic nodes are left out, even when asked for by name', () => {
    const contacts = [chat('ZBBS V4.3 get name advert (MT)', 0), chat('ZBBS V4.3', 1)];
    expect(names(rankContacts(contacts))).toEqual(['ZBBS V4.3']);
    expect(names(rankContacts(contacts, 'zbbs v4.3'))).toEqual(['ZBBS V4.3']);
  });

  test('direct links come before hops, and unknown routes come last', () => {
    const contacts = [chat('zbbs-unknown'), chat('zbbs-3', 3), chat('zbbs-direct', 0), chat('zbbs-1', 1)];
    expect(names(rankContacts(contacts))).toEqual(['zbbs-direct', 'zbbs-1', 'zbbs-3', 'zbbs-unknown']);
  });

  test('the most recent advert breaks ties', () => {
    const contacts = [chat('zbbs-old', 1, 100), chat('zbbs-new', 1, 200)];
    expect(names(rankContacts(contacts))).toEqual(['zbbs-new', 'zbbs-old']);
  });

  test('an explicit name bypasses the zbbs filter, case-insensitively', () => {
    const contacts = [chat('zbbs-a', 0), chat('Bob')];
    expect(names(rankContacts(contacts, 'bob'))).toEqual(['Bob']);
    expect(rankContacts(contacts, 'nobody')).toEqual([]);
  });
});

describe('describeAge', () => {
  beforeAll(() => setLocale('en'));
  const now = 1_800_000_000;

  test.each([
    [now - 5, 'just now'],
    [now - 180, '3 min ago'],
    [now - 7200, '2 h ago'],
    [now - 3 * 86400, '3 d ago'],
  ])('describes an advert heard at %p', (at, expected) => {
    expect(describeAge(at, now)).toBe(expected);
  });

  test('hides timestamps from clocks that are clearly wrong', () => {
    expect(describeAge(4409650, now)).toBe('');
    expect(describeAge(now + 86400, now)).toBe('');
    expect(describeAge(undefined, now)).toBe('');
  });
});
