import type { KeyEvent } from '@opentui/core';
import { BbsClient, type GattBbsTransport, type ModemContact } from 'bbs-core';
import { describeRoute, rankContacts } from './bbs-directory.ts';
import { pickBbs } from './bbs-picker.ts';
import { type DialOutcome, dialingLines } from './dialing-screen.ts';
import type { FullScreen } from './full-screen.ts';
import { t } from './i18n.ts';
import { keepPlaying, play } from './sound.ts';

const CONTACTS_WAIT_MS = 20000;
const POLL_MS = 200;
/** Over NUS the link sends HELLO up to three times, each waiting what the Companion estimates. */
const DIAL_TIMEOUT_MS = 60000;
/** The modem retransmits a lost message by itself, which takes longer. */
const MODEM_DIAL_TIMEOUT_MS = 45000;
const CONNECTED_PAUSE_MS = 1300;
const DIAL_TONES_MS = 900;
const HANDSHAKE_EVERY_MS = 2600;
/** Time for our advert to get on air before the BBS receives the first message. */
const ADVERT_SETTLE_MS = { direct: 3000, routed: 6000 };

export interface SelectOptions {
  /** BBS name asked for on the command line: it is dialled straight away, skipping the list. */
  wanted?: string;
  dialTimeoutMs?: number;
  advertSettleMs?: number;
  /** How long the "connected" screen stays before the app opens. */
  connectedPauseMs?: number;
}

type DialResult = 'answered' | 'silent' | 'cancelled';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Call {
  bbs: ModemContact;
  settleMs: number;
  timeoutMs: number;
}

/** The BBS modem drops a reply that arrives while it is still sending the contact list. */
async function waitUntilModemCanListen(link: GattBbsTransport): Promise<void> {
  const deadline = Date.now() + CONTACTS_WAIT_MS;
  while (link.mode === 'ble-modem' && !link.hasSyncedContacts() && Date.now() < deadline) await sleep(POLL_MS);
}

/** Introduces ourselves and asks the BBS for HELLO: only an answer proves it is reachable. */
function dialBbs(link: GattBbsTransport, { bbs, settleMs, timeoutMs }: Call): { result: Promise<DialResult>; cancel: () => void } {
  link.setTargetContact(bbs.pkHex);
  // Through the modem both HELLO attempts share the countdown displayed by the dialer.
  const probe = new BbsClient(link, { serialize: true, timeoutMs: timeoutMs / 2 });
  let hungUp = false;
  let cancel = (): void => undefined;
  const cancelled = new Promise<DialResult>((resolve) => {
    cancel = () => {
      hungUp = true;
      resolve('cancelled');
    };
  });
  const greet = async (): Promise<DialResult> => {
    await waitUntilModemCanListen(link);
    if (hungUp) return 'cancelled';
    await link.sendSelfAdvert(bbs.pathLen !== 0);
    await sleep(settleMs);
    if (hungUp) return 'cancelled';
    // Retransmissions restart the probe's wait; the countdown still ends the call.
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const over = new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(new Error()), timeoutMs); });
    await Promise.race([probe.hello(), over]).finally(() => clearTimeout(deadline));
    return 'answered';
  };
  // setTransport drops the probe's listener without closing the BLE link.
  const result = Promise.race([greet().catch((): DialResult => 'silent'), cancelled]).finally(() => probe.setTransport(link));
  return { result, cancel };
}

/** Shows the call to one BBS until it answers (true) or the user goes back to the list (false). */
async function callBbs(screen: FullScreen, link: GattBbsTransport, contact: ModemContact, options: SelectOptions): Promise<boolean> {
  const { dialTimeoutMs = link.mode === 'ble-modem' ? MODEM_DIAL_TIMEOUT_MS : DIAL_TIMEOUT_MS, connectedPauseMs = CONNECTED_PAUSE_MS } = options;
  const direct = contact.pathLen === 0;
  const settleMs = options.advertSettleMs ?? (direct ? ADVERT_SETTLE_MS.direct : ADVERT_SETTLE_MS.routed);
  for (;;) {
    const startedAt = Date.now();
    let outcome: DialOutcome = 'ringing';
    let gaveUpSecs = 0;
    let onKey = (_key: KeyEvent): void => undefined;
    screen.show({
      lines: (frame, width, height) =>
        dialingLines(
          {
            bbs: contact.name,
            route: describeRoute(contact),
            companion: link.deviceName,
            outcome,
            elapsedSecs: (Date.now() - startedAt) / 1000,
            timeoutSecs: outcome === 'noCarrier' ? gaveUpSecs : Math.round((settleMs + dialTimeoutMs) / 1000),
          },
          frame,
          width,
          height,
        ),
      onKey: (key) => onKey(key),
    });

    play('dial');
    const dial = dialBbs(link, { bbs: contact, settleMs, timeoutMs: dialTimeoutMs });
    onKey = (key) => {
      if (key.name === 'escape') dial.cancel();
    };
    const stopHandshake = keepPlaying('handshake', HANDSHAKE_EVERY_MS, DIAL_TONES_MS);
    const result = await dial.result.finally(stopHandshake);
    if (result === 'cancelled') return false;
    if (result === 'answered') {
      outcome = 'connected';
      play('connect');
      await sleep(connectedPauseMs);
      return true;
    }

    // The probe may give up before the countdown ends.
    gaveUpSecs = Math.ceil((Date.now() - startedAt) / 1000);
    outcome = 'noCarrier';
    play('noCarrier');
    const retry = await new Promise<boolean>((resolve) => {
      onKey = (key) => {
        if (key.name === 'return') resolve(true);
        else if (key.name === 'escape') resolve(false);
      };
    });
    if (!retry) return false;
  }
}

/** Waits for the contact dump to bring the BBS named on the command line. */
async function waitForBbs(link: GattBbsTransport, wanted: string): Promise<ModemContact> {
  const deadline = Date.now() + CONTACTS_WAIT_MS;
  for (;;) {
    const settled = link.hasSyncedContacts() || Date.now() > deadline;
    const [best] = rankContacts(link.getContacts(), wanted);
    if (best) return best;
    if (settled) throw new Error(t('No contact matching "{wanted}" found.', { wanted }));
    await sleep(POLL_MS);
  }
}

/** Lets the user pick a BBS and dials it until one answers; null when the user quits. */
export async function selectBbs(screen: FullScreen, link: GattBbsTransport, options: SelectOptions = {}): Promise<ModemContact | null> {
  let preselected = options.wanted ? await waitForBbs(link, options.wanted) : null;
  let lastDialled: string | undefined;
  for (;;) {
    const contact = preselected ?? (await pickBbs(screen, link, lastDialled));
    preselected = null;
    if (!contact || (await callBbs(screen, link, contact, options))) return contact;
    lastDialled = contact.pkHex;
  }
}
