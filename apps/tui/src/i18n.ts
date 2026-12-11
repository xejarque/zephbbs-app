/**
 * Minimal gettext-style i18n: the English text is the key, so a missing translation
 * falls back to readable English instead of a code like "view.boards.title".
 */
export type Locale = 'en' | 'es';

export const DEFAULT_LOCALE: Locale = 'es';

const ES: Record<string, string> = {
  // views
  boards: 'tablones',
  bulletins: 'boletines',
  mail: 'correo',
  media: 'medios',
  feeds: 'datos',
  hof: 'récords',
  users: 'usuarios',
  menu: 'inicio',
  settings: 'ajustes',
  'Settings: language and preferences': 'Ajustes: idioma y preferencias',
  'Home: choose where to go': 'Inicio: elige a dónde ir',
  'Message boards: read and post': 'Tablones de mensajes: leer y publicar',
  'Official notices and BBS rules': 'Avisos oficiales y normas del BBS',
  'Private mail: read, send, delete': 'Correo privado: leer, enviar, borrar',
  'ANSI art and media gallery': 'Galería de arte ANSI y medios',
  'Weather, solar and news feeds': 'Tiempo, actividad solar y noticias',
  'Hall of fame: top scores': 'Salón de la fama: mejores puntuaciones',
  'Registered BBS users': 'Usuarios registrados del BBS',
  // columns
  '#': '#',
  ID: 'ID',
  KEY: 'TECLA',
  'GO TO': 'IR A',
  DESCRIPTION: 'DESCRIPCIÓN',
  NAME: 'NOMBRE',
  POSTS: 'POSTS',
  TITLE: 'TÍTULO',
  FROM: 'DE',
  PREVIEW: 'VISTA PREVIA',
  HANDLE: 'USUARIO',
  ROLE: 'ROL',
  KIND: 'TIPO',
  SIZE: 'TAMAÑO',
  FEED: 'DATOS',
  SUMMARY: 'RESUMEN',
  SETTING: 'AJUSTE',
  VALUE: 'VALOR',
  SCORE: 'PUNTOS',
  // view actions and prompts
  post: 'publicar',
  new: 'nuevo',
  delete: 'borrar',
  'delete post': 'borrar publicación',
  'Post number': 'Número de publicación',
  'Choose a post number shown in this board.': 'Elegí un número de publicación de este tablón.',
  'Delete post #{id} from {board}? (y/N)': '¿Borrar la publicación #{id} de {board}? (s/N)',
  'post #{id} deleted': 'publicación #{id} borrada',
  'Your message': 'Tu mensaje',
  'To (user)': 'Para (usuario)',
  Message: 'Mensaje',
  'Delete this mail? (y/N)': '¿Borrar este correo? (s/N)',
  'Delete this item? (y/N)': '¿Borrar este elemento? (s/N)',
  'enter accept · esc cancel': 'intro aceptar · esc cancelar',
  'press a key to close': 'pulsa una tecla para cerrar',
  'Looking up users…': 'Buscando usuarios…',
  'No user matches; it will be sent as typed.': 'Ningún usuario coincide; se enviará tal cual.',
  '↑↓ choose · tab complete · enter accept · esc cancel': '↑↓ elegir · tab completar · intro aceptar · esc cancelar',
  'Sending over the radio…': 'Enviando por radio…',
  Done: 'Hecho',
  Error: 'Error',
  'Which view? (boards, mail, users…)': '¿Qué vista? (tablones, correo, usuarios…)',
  'Show rows containing': 'Mostrar las filas que contengan',
  'Could not load. Press r to try again.': 'No se pudo cargar. Pulsa r para reintentar.',
  'Nothing matches the filter.': 'Nada coincide con el filtro.',
  'Nothing here yet.': 'Aquí todavía no hay nada.',
  'posted #{seq} to {board}': 'publicado #{seq} en {board}',
  'mail #{id} sent to {target}': 'correo #{id} enviado a {target}',
  'mail #{id} deleted': 'correo #{id} borrado',
  'media #{id} deleted': 'medio #{id} borrado',
  // view contents
  '(empty board)': '(tablón vacío)',
  pinned: 'fijado',
  from: 'de',
  'board / {name}': 'tablón / {name}',
  'bulletin / {title}': 'boletín / {title}',
  'mail / {from}': 'correo / {from}',
  'media / {title} · {author} · {crc}': 'medios / {title} · {author} · {crc}',
  'crc ok': 'crc ok',
  'crc MISMATCH ({actual} != {expected})': 'crc NO COINCIDE ({actual} != {expected})',
  '{kind} item, {size} bytes. Preview is only available for ANSI art.':
    'Elemento {kind}, {size} bytes. La vista previa solo está disponible para arte ANSI.',
  weather: 'tiempo',
  solar: 'solar',
  news: 'noticias',
  'feeds / weather @ {location}': 'datos / tiempo @ {location}',
  'feeds / solar': 'datos / solar',
  'feeds / news ({source})': 'datos / noticias ({source})',
  Bands: 'Bandas',
  'hum {value}%': 'hum {value}%',
  'wind {value} km/h': 'viento {value} km/h',
  'rain {value}%': 'lluvia {value}%',
  SYSOP: 'SYSOP',
  user: 'usuario',
  Language: 'Idioma',
  'Auto (system: {language})': 'Automático (sistema: {language})',
  'language set to {language}': 'idioma cambiado a {language}',
  '--lang / ZEPHBBS_LANG still override it on startup': '--lang / ZEPHBBS_LANG siguen mandando al arrancar',
  'could not save settings: {message}': 'no se pudieron guardar los ajustes: {message}',
  // app
  'loading {name}…': 'cargando {name}…',
  '{n} {name}': '{n} {name}',
  'reading…': 'leyendo…',
  '{label}…': '{label}…',
  cancelled: 'cancelado',
  'nothing selected': 'nada seleccionado',
  'unknown view: {word} (try ?)': 'vista desconocida: {word} (prueba ?)',
  'error: {message}': 'error: {message}',
  Open: 'Abrir',
  Back: 'Atrás',
  Help: 'Ayuda',
  View: 'Vista',
  Quit: 'Salir',
  Filter: 'Filtro',
  Refresh: 'Refrescar',
  connected: 'conectado',
  connecting: 'conectando',
  disconnected: 'desconectado',
  // header
  'Node:': 'Nodo:',
  'Link:': 'Enlace:',
  'Mail:': 'Correo:',
  'Boards:': 'Tablones:',
  'Radio:': 'Radio:',
  'Battery:': 'Batería:',
  'Uptime:': 'Activo:',
  '{n} unread': '{n} sin leer',
  '{n} nbrs': '{n} vecinos',
  // splash
  'Z E P H C O R E   B B S   T E R M I N A L': 'T E R M I N A L   Z E P H C O R E   B B S',
  // help
  help: 'ayuda',
  NAVIGATION: 'NAVEGACIÓN',
  '  up/down, j / k   move (scroll when reading)': '  arriba/abajo, j/k  mover (desplazar al leer)',
  '  Home/End, g / G first / last row': '  Inicio/Fin, g / G  primera / última fila',
  '  PgUp / PgDn     jump 10 rows': '  RePág / AvPág      saltar 10 filas',
  '  Enter, right    open the selected row': '  Enter, derecha     abrir la fila seleccionada',
  '  Esc, left       go back': '  Esc, izquierda     volver atrás',
  '  r               refresh': '  r                  refrescar',
  PROMPTS: 'ENTRADA DE TEXTO',
  '  :name           switch view (see below)': '  :nombre            cambiar de vista (ver abajo)',
  '  /text           filter rows, Esc clears it': '  /texto             filtrar filas, Esc lo limpia',
  '  :q  or  q       quit': '  :q  o  q           salir',
  VIEWS: 'VISTAS',
  'Each view lists its own actions in the key bar at the top (post, new mail, delete...).':
    'Cada vista muestra sus propias acciones en la barra de atajos superior (publicar, nuevo correo, borrar...).',
  // repeater sections
  'Green phosphor': 'Fósforo verde',
  'Amber': 'Ámbar',
  'Ice blue': 'Azul hielo',
  'Synthwave': 'Synthwave',
  'White': 'Blanco',
  'Theme': 'Tema',
  'theme: {name}': 'tema: {name}',
  'CRT effect': 'Efecto CRT',
  'On': 'Sí',
  'Off': 'No',
  'CRT effect off': 'efecto CRT desactivado',
  'CRT effect on': 'efecto CRT activado',
  'LoRa radio': 'Radio LoRa',
  'Mesh network': 'Red mallada',
  'press a key to skip': 'pulsa una tecla para saltar',
  'new mail ({n} unread)': 'correo nuevo ({n} sin leer)',
  '{n} new in {board}': '{n} nuevos en {board}',
  '{n} more below': '{n} más abajo',
  '{n} more above': '{n} más arriba',
  '1 hop': '1 salto',
  'no answer: saved copy from {age}': 'sin respuesta: copia guardada {age}',
  'saved {age}': 'guardado {age}',
  'latest': 'novedades',
  'The latest messages of every board': 'Los últimos mensajes de cada tablón',
  'BOARD': 'TABLÓN',
  'AUTHOR': 'AUTOR',
  'MESSAGE': 'MENSAJE',
  'Open "latest" (key n) to see them here.': 'Entra en «novedades» (tecla n) para verlos aquí.',
  'latest messages': 'últimos mensajes',
  'No repeater among your contacts yet. Wait for its advert and press r.': 'Todavía no hay ningún repetidor en tus contactos. Espera su anuncio y pulsa r.',
  'looks like the one of this BBS': 'parece el de esta BBS',
  'repeater chosen: {name}': 'repetidor elegido: {name}',
  'Name': 'Nombre',
  'Firmware': 'Firmware',
  'Owner': 'Propietario',
  'Uptime': 'Encendido',
  'Battery': 'Batería',
  'Temperature': 'Temperatura',
  'Last SNR': 'Último SNR',
  'Last RSSI': 'Último RSSI',
  'Noise floor': 'Ruido de fondo',
  'Airtime sending': 'Tiempo de aire (TX)',
  'Airtime receiving': 'Tiempo de aire (RX)',
  'Packets received': 'Paquetes recibidos',
  'Packets sent': 'Paquetes enviados',
  'Duplicates': 'Duplicados',
  'Receive errors': 'Errores de recepción',
  'Send queue': 'Cola de envío',
  'Neighbours': 'Vecinos',
  'choose a repeater': 'elige un repetidor',
  'Round trip: {secs} s': 'Ida y vuelta: {secs} s',
  'The SNR next to each node is how well it heard the previous one.': 'El SNR junto a cada nodo indica cómo de bien oyó al anterior.',
  'trace / {name}': 'trace / {name}',
  'Only repeaters answer a trace.': 'Solo los repetidores responden a un trace.',
  'Node name': 'Nombre del nodo',
  'Transmit power (dBm)': 'Potencia de emisión (dBm)',
  'Radio (freq,bw,sf,cr)': 'Radio (frec,ab,sf,cr)',
  'Forward packets': 'Reenviar paquetes',
  'Local advert every (min)': 'Anuncio local cada (min)',
  'Maximum hops': 'Saltos máximos',
  'Guest password': 'Contraseña de invitado',
  'Latitude': 'Latitud',
  'Longitude': 'Longitud',
  'That password only gives guest access.': 'Esa contraseña solo da acceso de invitado.',
  'logged in as admin': 'has entrado como admin',
  'settings read': 'ajustes leídos',
  'Choose your repeater first, in "node".': 'Primero elige tu repetidor en «nodo».',
  'Log in as admin': 'Entrar como admin',
  'press enter and type the password': 'pulsa intro y escribe la contraseña',
  '— (v reads them all)': '— (v los lee todos)',
  'Open "node" (key 9) and choose your repeater to see its battery, radio and neighbours here.': 'Entra en «nodo» (tecla 9) y elige tu repetidor para ver aquí su batería, radio y vecinos.',
  'node': 'nodo',
  'radio': 'radio',
  'Noise': 'Ruido',
  'Traffic': 'Tráfico',
  'neighbours': 'vecinos',
  'the repeater did not answer': 'el repetidor no respondió',
  'your Companion refused the request': 'tu Companion rechazó la petición',
  'wrong password, or the repeater did not answer': 'contraseña incorrecta, o el repetidor no respondió',
  'Firmware version and build date': 'Versión del firmware y fecha',
  'Board manufacturer name': 'Fabricante de la placa',
  'Show the current time (UTC)': 'Ver la hora actual (UTC)',
  'Set the clock from your Companion': 'Poner en hora con tu Companion',
  'Announce the node to the whole mesh': 'Anunciar el nodo a toda la malla',
  'Announce the node to direct neighbours only': 'Anunciar el nodo solo a vecinos directos',
  'List the neighbours it hears': 'Lista de vecinos que oye',
  'Ask nearby nodes to identify themselves': 'Pedir a los nodos cercanos que se identifiquen',
  'Forget a neighbour (by public key)': 'Olvidar un vecino (por clave pública)',
  'Rename the node': 'Cambiar el nombre del nodo',
  'Frequency, bandwidth, SF and coding rate': 'Frecuencia, ancho de banda, SF y coding rate',
  'Transmit power in dBm': 'Potencia de emisión en dBm',
  'Forward packets of other nodes': 'Reenviar paquetes de otros nodos',
  'Change the admin password (max 15 characters)': 'Cambiar la contraseña de admin (máx. 15 caracteres)',
  'Show or change power saving': 'Ver o cambiar el ahorro de energía',
  'GPS status': 'Estado del GPS',
  'Show the region map': 'Ver el mapa de regiones',
  'Which repeaters delivered the most packets': 'Qué repetidores han entregado más paquetes',
  'Packets heard by number of hops': 'Paquetes oídos según los saltos',
  'Packets dropped by the firewall': 'Paquetes descartados por el cortafuegos',
  'BBS users, boards and disk usage': 'Usuarios, tablones y disco de la BBS',
  'Change the BBS welcome message': 'Cambiar el mensaje de bienvenida de la BBS',
  'Create a message board': 'Crear un tablón',
  'Ban a user from the BBS': 'Expulsar a un usuario de la BBS',
  'Start logging packets': 'Empezar a registrar paquetes',
  'Stop logging packets': 'Dejar de registrar paquetes',
  'Reset all counters': 'Poner los contadores a cero',
  'Restart the node': 'Reiniciar el nodo',
  'No known route to {name}.': 'No hay ruta conocida hasta {name}.',
  'You need to log in as admin first (key l).': 'Primero tienes que entrar como admin (tecla l).',
  'This connection cannot reach repeaters.': 'Con esta conexión no se puede hablar con repetidores.',
  'Could not connect to {name}. If this computer was paired with it before, forget it in the Bluetooth settings and try again.': 'No se ha podido conectar con {name}. Si este ordenador estuvo emparejado con él, olvídalo en los ajustes de Bluetooth y vuelve a intentarlo.',
  'update your Companion firmware to reach repeaters over this connection': 'actualiza el firmware de tu Companion para hablar con repetidores por esta conexión',
  'My repeater: battery, radio and traffic': 'Mi repetidor: batería, radio y tráfico',
  'ITEM': 'DATO',
  'Nodes your repeater hears, with their signal': 'Nodos que oye tu repetidor, con su señal',
  'NODE': 'NODO',
  'SIGNAL': 'SEÑAL',
  'SNR': 'SNR',
  'HEARD': 'OÍDO',
  'trace': 'trace',
  'Measure the path to any repeater, hop by hop': 'Medir el camino a un repetidor, salto a salto',
  'ROUTE': 'RUTA',
  'map': 'mapa',
  'Tree of the mesh: who is reached through whom': 'Árbol de la malla: por dónde se llega a cada nodo',
  'MESH  (◆ repeater  ● user)': 'MALLA  (◆ repetidor  ● usuario)',
  'graphs': 'gráficas',
  'How battery, signal and traffic change over time': 'Evolución de batería, señal y tráfico',
  'METRIC': 'MEDIDA',
  'TREND  (r adds a reading)': 'EVOLUCIÓN  (r añade una lectura)',
  'NOW': 'AHORA',
  'admin': 'admin',
  'Configure your repeater (needs its password)': 'Configurar tu repetidor (pide su contraseña)',
  'terminal': 'terminal',
  'Send commands to your repeater, with help for each one': 'Mandar comandos a tu repetidor, con ayuda de cada uno',
  'COMMAND': 'COMANDO',
  'WHAT IT DOES': 'QUÉ HACE',
  'change repeater': 'cambiar repetidor',
  'admin login': 'entrar como admin',
  'Admin password': 'Contraseña de admin',
  'read values': 'leer valores',
  'edit': 'editar',
  'New value': 'Nuevo valor',
  'send advert': 'enviar anuncio',
  'reboot': 'reiniciar',
  'Reboot the repeater? (y/N)': '¿Reiniciar el repetidor? (s/N)',
  'command': 'comando',
  'Command': 'Comando',
  // paging
  'load more': 'ver más',
  'reading more…': 'leyendo más…',
  'reading {page} of {total}…': 'leyendo {page} de {total}…',
  'could not read everything (m to retry): {message}': 'no se pudo leer todo (m para reintentar): {message}',
  '  m               load more': '  m                  ver más',
  // cli
  'route unknown': 'ruta desconocida',
  'just now': 'ahora mismo',
  '{n} min ago': 'hace {n} min',
  '{n} h ago': 'hace {n} h',
  '{n} d ago': 'hace {n} d',
  'Looking for BBSes… {n} contacts read': 'Buscando BBS… {n} contactos leídos',
  'No zbbs BBS yet. Listening for adverts…': 'Todavía no hay ninguna BBS zbbs. Escuchando anuncios…',
  'BBS found: {n} · still listening': 'BBS encontradas: {n} · sigo escuchando',
  '↑/↓ choose · enter connect · r refresh · q quit': '↑/↓ elegir · intro conectar · r actualizar · q salir',
  'YOU': 'TÚ',
  'CALLING…': 'LLAMANDO…',
  'esc cancel': 'esc cancelar',
  'The BBS did not answer in {s}s. Is it switched on and in range?': 'La BBS no respondió en {s}s. ¿Está encendida y al alcance?',
  'enter retry · esc back to the list': 'intro reintentar · esc volver a la lista',
  'Scanning for BLE Companions': 'Buscando Companions BLE',
  'Connecting to the Companion': 'Conectando con el Companion',
  'Press any key to exit': 'Pulsa una tecla para salir',
  'Select a Companion (↑/↓, enter)': 'Elige un Companion (↑/↓, intro)',
  'direct': 'directo',
  '{n} hops': '{n} saltos',
  'BLE step "{step}" did not answer in {s}s.': 'El paso BLE "{step}" no respondió en {s}s.',
  'Talking to {name}.': 'Hablando con {name}.',
  'No BLE device matching "{wanted}" found.': 'No se encontró ningún dispositivo BLE que coincida con "{wanted}".',
  'No BLE Companion found.': 'No se encontró ningún Companion BLE.',
  'No contact matching "{wanted}" found.': 'No se encontró ningún contacto que coincida con "{wanted}".',
  'Unknown device {id}; run scan() first.': 'Dispositivo {id} desconocido; ejecuta scan() primero.',
  'No BLE device selected.': 'No hay ningún dispositivo BLE seleccionado.',
  'Selected BLE device is no longer known; scan again.': 'El dispositivo BLE seleccionado ya no se conoce; vuelve a buscar.',
  'Service {uuid} not exposed by device.': 'El dispositivo no expone el servicio {uuid}.',
  'Bluetooth adapter not ready (state: {state}). Check permissions and that Bluetooth is on.':
    'Adaptador Bluetooth no listo (estado: {state}). Revisa los permisos y que el Bluetooth esté activado.',
};

let current: Locale = DEFAULT_LOCALE;

export function setLocale(locale: Locale): void {
  current = locale;
}

export function getLocale(): Locale {
  return current;
}

/** Spanish dictionary, exposed so tests can check that every UI string is translated. */
export function spanishKeys(): string[] {
  return Object.keys(ES);
}

export function t(text: string, params?: Record<string, string | number>): string {
  const template = (current === 'es' ? ES[text] : undefined) ?? text;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, key: string) => (key in params ? String(params[key]) : match));
}

/** Maps a POSIX locale ("es_ES.UTF-8"), a BCP 47 tag ("es-ES") or a bare language to a Locale. */
export function parseLocale(raw: string | undefined): Locale | null {
  const tag = raw?.trim().toLowerCase();
  if (!tag || tag === 'c' || tag === 'posix' || tag.startsWith('c.')) return null;
  const language = tag.split(/[._@-]/)[0]!;
  if (['es', 'ca', 'gl', 'eu'].includes(language)) return 'es';
  return /^[a-z]{2,3}$/.test(language) ? 'en' : null;
}

export interface LocaleSources {
  flag?: string;
  /** Language the user saved in the settings screen. */
  saved?: string;
  env: Record<string, string | undefined>;
  /** First language of the OS preferences (macOS AppleLanguages), if available. */
  system?: () => string | undefined;
}

/** --lang, ZEPHBBS_LANG, the saved setting, the standard env vars, the OS preference, then Spanish. */
export function detectLocale({ flag, saved, env, system }: LocaleSources): Locale {
  const candidates = [flag, env.ZEPHBBS_LANG, saved, env.LC_ALL, env.LC_MESSAGES, env.LANG];
  for (const raw of candidates) {
    const locale = parseLocale(raw);
    if (locale) return locale;
  }
  return parseLocale(system?.()) ?? DEFAULT_LOCALE;
}

/** First entry of macOS `AppleLanguages`, e.g. "es-ES". Undefined on other platforms. */
export function macSystemLanguage(): string | undefined {
  if (process.platform !== 'darwin') return undefined;
  try {
    const out = Bun.spawnSync(['defaults', 'read', '-g', 'AppleLanguages'], { stderr: 'ignore' });
    return /"?([A-Za-z]{2,3}(?:-[A-Za-z0-9]+)*)"?\s*,?/.exec(out.stdout.toString().replace(/[()]/g, ''))?.[1];
  } catch {
    return undefined;
  }
}
