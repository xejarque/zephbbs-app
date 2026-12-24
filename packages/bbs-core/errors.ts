/** What a refusal of the BBS means, in the words the app shows. */

const REFUSALS: Record<string, string> = {
  AUTH_REQ: 'Esta BBS pide contraseña. Inicia sesión para continuar.',
  BAD_PASS: 'Contraseña incorrecta.',
  BANNED: 'El SysOp te ha bloqueado en esta BBS.',
  RATE_LIMIT: 'Vas demasiado rápido para la radio. Espera unos segundos.',
  READ_ONLY: 'Esta BBS es de solo lectura: no admite mensajes.',
  POST_ERR: 'El tablón está lleno o ya no existe.',
  MAIL_ERR: 'La BBS no pudo guardar el mensaje.',
  MAIL_QUOTA: 'Has llegado al límite de mensajes que puedes enviar.',
  MAIL_FULL: 'El buzón de esa persona está lleno.',
  STORE_ERR: 'La BBS no pudo guardar los datos en su memoria.',
  NOT_FOUND: 'Eso ya no está en la BBS.',
  BAD_ARG: 'La BBS no aceptó los datos enviados.',
  BAD_TEXT: 'La BBS no aceptó el texto: puede estar vacío o ser demasiado largo.',
  BAD_LIST: 'Esta BBS no tiene esa sección.',
  BAD_DOOR: 'Esta BBS no tiene ese minijuego.',
  BAD_GAME: 'Esta BBS no tiene ese juego.',
  BAD_OPP: 'Ese rival no está registrado en la BBS.',
  BAD_FEED: 'Esta BBS no ofrece noticias.',
  CREATE_ERR: 'La BBS no puede abrir más partidas ahora mismo.',
  GAME_OVER: 'La partida ya ha terminado.',
  ILLEGAL_MOVE: 'La BBS rechazó la jugada por ilegal.',
  NOT_YOUR_TURN: 'Todavía no es tu turno.',
  NOT_PLAYER: 'No juegas en esta partida.',
  FORBIDDEN: 'Solo puede hacerlo quien lo publicó o el SysOp.',
  NOT_READY: 'La BBS se está preparando. Vuelve a intentarlo en unos segundos.',
  IO_ERR: 'La BBS no pudo leer su memoria.',
  BAD_CRC: 'El archivo llegó dañado. Vuelve a intentarlo.',
  CHUNK_ERR: 'Se perdió un fragmento del archivo. Vuelve a intentarlo.',
  ROOM_OFF: 'Este nodo no tiene una sala abierta.',
  ROOM_AUTH: 'La sala pide contraseña.',
  ROOM_RO: 'La sala es de solo lectura.',
  UNKNOWN_CMD: 'La versión de esta BBS no conoce esa función.',
};

/** The code of a refusal such as "POST failed: RATE_LIMIT", or '' for any other failure. */
export function refusalCode(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /^[A-Z_]+ failed: ([A-Z_]+)$/.exec(message)?.[1] ?? '';
}

/** A refusal in words; the message of an error that already has them; `fallback` otherwise. */
export function explainBbsError(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : '';
  if (/^Timeout waiting for /.test(message)) return 'La BBS no ha respondido a tiempo. Vuelve a intentarlo.';
  const code = refusalCode(error);
  if (code) return Object.hasOwn(REFUSALS, code) ? REFUSALS[code]! : fallback;
  return /^[A-Z_]+ failed/.test(message) || !message ? fallback : message;
}
