import { describe, expect, test } from 'bun:test';
import { pickContact } from './ble-session.ts';

const contact = (name: string, pkHex = name) => ({ pkHex, type: 1, name });

describe('pickContact', () => {
  const contacts = [contact('Alice'), contact('Hill BBS'), contact('Bob')];

  test('prefers a contact named BBS over the first one', () => {
    expect(pickContact(contacts)?.name).toBe('Hill BBS');
  });

  test('falls back to the first contact when none looks like a BBS', () => {
    expect(pickContact([contact('Alice'), contact('Bob')])?.name).toBe('Alice');
  });

  test('an explicit name wins, case-insensitively', () => {
    expect(pickContact(contacts, 'bob')?.name).toBe('Bob');
    expect(pickContact(contacts, 'nobody')).toBeUndefined();
  });
});
