import { describe, expect, test } from 'bun:test';
import { rankContacts } from './ble-session.ts';

const repeater = (name: string, pathLen?: number, lastAdvert?: number) => ({ pkHex: name, type: 2, name, pathLen, lastAdvert });

describe('rankContacts', () => {
  test('only repeaters named zbbs qualify', () => {
    const contacts = [repeater('2FCG BASE V4 BBS (MT)', 0), { ...repeater('zbbs chat'), type: 1 }, repeater('ZBBS-Hill', 2)];
    expect(rankContacts(contacts).map((c) => c.name)).toEqual(['ZBBS-Hill']);
  });

  test('direct links come before hops, and unknown routes come last', () => {
    const contacts = [repeater('zbbs-unknown'), repeater('zbbs-3', 3), repeater('zbbs-direct', 0), repeater('zbbs-1', 1)];
    expect(rankContacts(contacts).map((c) => c.name)).toEqual(['zbbs-direct', 'zbbs-1', 'zbbs-3', 'zbbs-unknown']);
  });

  test('the most recent advert breaks ties', () => {
    const contacts = [repeater('zbbs-old', 1, 100), repeater('zbbs-new', 1, 200)];
    expect(rankContacts(contacts).map((c) => c.name)).toEqual(['zbbs-new', 'zbbs-old']);
  });

  test('an explicit name bypasses the zbbs filter, case-insensitively', () => {
    const contacts = [repeater('zbbs-a', 0), { ...repeater('Bob'), type: 1 }];
    expect(rankContacts(contacts, 'bob').map((c) => c.name)).toEqual(['Bob']);
    expect(rankContacts(contacts, 'nobody')).toEqual([]);
  });

  test('no zbbs contact yields no candidates', () => {
    expect(rankContacts([repeater('Hill BBS', 0)])).toEqual([]);
  });
});
