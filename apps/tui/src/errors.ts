/** Every failure in the language of the interface: bbs-core words its own in one language only. */
import {
  BbsLinkClosedError,
  BbsMediaError,
  BbsReplyTimeout,
  BbsSendRefusedError,
  BbsTextTooLongError,
  CompanionChannelError,
  RepeaterError,
  type RepeaterFailure,
} from 'bbs-core';
import { t } from './i18n.ts';

const REPEATER_FAILURES: Record<RepeaterFailure, () => string> = {
  timeout: () => t('the repeater did not answer'),
  refused: () => t('your Companion refused the request'),
  login: () => t('wrong password, or the repeater did not answer'),
  firmware: () => t('update your Companion firmware to reach repeaters over this connection'),
};

/** Codes the BBS answers when it refuses a command. */
const REFUSALS: Record<string, () => string> = {
  AUTH_REQ: () => t('This BBS asks for a password.'),
  BANNED: () => t('The SysOp has blocked you on this BBS.'),
  RATE_LIMIT: () => t('Too many requests for the radio. Wait a few seconds.'),
  READ_ONLY: () => t('This BBS is read-only.'),
  POST_ERR: () => t('The board is full or no longer exists.'),
  MAIL_ERR: () => t('The BBS could not store the message.'),
  MAIL_QUOTA: () => t('You have reached the limit of messages you can send.'),
  MAIL_FULL: () => t('That mailbox is full.'),
  STORE_ERR: () => t('The BBS could not store the message.'),
  NOT_FOUND: () => t('That is no longer on the BBS.'),
  BAD_ARG: () => t('The BBS did not accept the data sent.'),
  BAD_TEXT: () => t('The BBS did not accept the text: it may be empty or too long.'),
  BAD_LIST: () => t('This BBS does not have that section.'),
  BAD_FEED: () => t('This BBS does not have that section.'),
  FORBIDDEN: () => t('Only its author or the SysOp can do that.'),
  NOT_READY: () => t('The BBS is starting up. Try again in a few seconds.'),
  IO_ERR: () => t('The BBS could not read its storage.'),
  BAD_CRC: () => t('The file arrived damaged. Try again.'),
  CHUNK_ERR: () => t('The file arrived damaged. Try again.'),
};

/** Untyped errors of bbs-core, by their exact text. */
export const CORE_MESSAGES: Record<string, () => string> = {
  'BLE Companion is not connected.': () => t('The Companion is disconnected.'),
  'Select a target Repeater BBS contact first.': () => t('No BBS chosen. Use :bbs to choose one.'),
  'Command too long for this connection.': () => t('That command is too long for this connection.'),
  'Ya hay una consulta SysOp en curso.': () => t('Another request is still running. Try again in a moment.'),
  'Ya hay un borrado en curso.': () => t('Another request is still running. Try again in a moment.'),
  'Cambió la conexión con la BBS.': () => t('The connection closed before the BBS answered.'),
  'La BBS no confirmó el borrado. Actualiza el tablón para comprobarlo.': () => t('The BBS did not confirm the deletion. Refresh the board to check.'),
  'Actualiza el tablón y reconecta antes de intentar otro borrado.': () => t('Refresh the board and reconnect before deleting again.'),
  'La BBS no confirmó el borrado: solo puedes borrar tus publicaciones.': () => t('The BBS did not confirm the deletion: you can only delete your own posts.'),
  'Selecciona una sala por NUS y usa como máximo 15 bytes de contraseña.': () => t('Choose a room over NUS and use a password of 15 bytes at most.'),
  'Cambió la conexión.': () => t('The connection changed. Try again.'),
  'Sin permiso de escritura en la sala.': () => t('You cannot write in this room.'),
  'Mensaje vacío o demasiado largo.': () => t('The message is empty or too long.'),
};

function channelError(error: CompanionChannelError): string {
  switch (error.reason) {
    case 'main-link': return t('Channel chat needs the main BLE connection. The second connection keeps the mobile app on the main link.');
    case 'disconnected': return t('The Companion is disconnected.');
    case 'timeout': return t('The Companion did not answer the channel request.');
    case 'refused': return t('The Companion refused the channel send.');
    case 'unconfirmed': return t('The Companion did not confirm the send. Your draft is saved for this session.');
  }
}

/** The code of a refusal such as "POST failed: RATE_LIMIT". */
function refusalCode(err: unknown): string | undefined {
  if (err instanceof BbsMediaError) return err.code;
  return err instanceof Error ? /^[A-Z_]+ failed: (.+)$/s.exec(err.message)?.[1] : undefined;
}

/** Failures of the moment: the same command may well succeed next time. */
const PASSING = new Set(['RATE_LIMIT', 'NOT_READY', 'IO_ERR', 'BAD_CRC', 'CHUNK_ERR']);

/** The BBS did answer, with a no that a saved copy would hide. */
export const isRefusal = (err: unknown): boolean => {
  const code = refusalCode(err);
  return code !== undefined && !PASSING.has(code);
};

const known = (table: Record<string, () => string>, key: string): string | undefined =>
  Object.hasOwn(table, key) ? table[key]!() : undefined;

export function explain(err: unknown): string {
  if (err instanceof CompanionChannelError) return channelError(err);
  if (err instanceof RepeaterError) return REPEATER_FAILURES[err.failure]();
  if (err instanceof BbsLinkClosedError) return t('The connection closed before the BBS answered.');
  if (err instanceof BbsSendRefusedError) {
    return err.status === 1 ? t('Your Companion does not have that BBS among its contacts.') : t('Your Companion could not send the message. Try again.');
  }
  if (err instanceof BbsTextTooLongError) {
    return t('The message takes {bytes} bytes and the limit is {max}. Accented letters take two.', { bytes: err.bytes, max: err.max });
  }
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof BbsReplyTimeout || message.startsWith('Timeout waiting for ')) return t('The BBS did not answer in time. Try again.');
  const code = refusalCode(err);
  if (code !== undefined) return known(REFUSALS, code) ?? t('The BBS refused the request ({code}).', { code });
  return known(CORE_MESSAGES, message) ?? message;
}
