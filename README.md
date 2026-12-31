<img src="assets/brand/zbbs-logo.svg" alt="ZBBS" width="280">

# ZephBBS

App gráfica para entrar en una BBS que vive dentro de un repetidor LoRa: tablones, correo, salas y partidas, sin Internet.

**[Web del proyecto](https://xejarque.github.io/zephbbs-app/)** · **[Demo en el navegador](https://xejarque.github.io/zephbbs-app/demo/)** · [Versión de terminal](https://xejarque.github.io/zephbbs-cli/)

Habla con el **Repeater-Native BBS** de [ZephtaCore](https://github.com/xejarque/ZephtaCore) a través de un Companion MeshCore, por Bluetooth LE y con el protocolo `@B1:`.

| Plataforma | Bluetooth | Comprobado |
|---|---|---|
| Web (Chrome, Edge, Arc) | Sí | Conexión y respuesta de una BBS real en macOS. Falta probar escritura y reconexión con radio |
| Android | Implementado | El APK compila. Sin probar en un teléfono |
| iPhone y iPad | Implementado | Solo en el simulador |
| macOS | Implementado | Busca radios con el Bluetooth de un Mac. Falta conectar con una radio real |
| Linux y Windows | Implementado | Conexión y lectura con una radio simulada. Falta probar con una real |

En Linux y Windows, empareja antes el Companion en los ajustes de Bluetooth del sistema si no te pide el PIN al conectar.

## Estado de desarrollo

La app usa los contactos cuyo nombre contiene `ZBBS`, el sufijo que ZephtaCore pone a sus BBS, incluido el acceso privado.
También la BBS alcanzada por Meshtastic, que un Companion ZephtaCore muestra con `(MT)`. Un repetidor con firmware
anterior (sufijo `BBS`) deja de aparecer hasta que se actualice.
En todas las plataformas, conecta el Companion y elige una BBS aunque solo haya
una. La lista de contactos puede guardarse en caché, la elección no se restaura.
Usa «Cambiar BBS» en la cabecera o `:bbs` en la terminal. Con NUS, cuando
llega un anuncio nuevo, el cliente consulta la clave al Companion y solo muestra
el contacto si la radio lo ha guardado. Con el módem adicional, actualiza la lista
manualmente para ver nuevos contactos.
Los medios se conservan para la demo. El firmware de la serie 1.19.0-ztc.2 se compila sin almacenamiento multimedia por defecto.

En un tablón local puedes pedir que se elimine una publicación tuya. La BBS comprueba la clave de autor.
En tablones compartidos retira tus publicaciones desde la BBS en la que las escribiste.
La retirada se propaga al sincronizar con pares actualizados. La moderación de SysOp sigue siendo local.
La [terminal](apps/tui/README.md) permite consultar vecinos MeshCore y Meshtastic por separado y entrar en salas por NUS con `zbbs --salas` sin pasar por una BBS.
En la app, conecta por NUS y abre **Enlace → Salas y vecinos**. Elige un repetidor para ver
MeshCore o para consultar Meshtastic con contraseña de administrador. Para chatear, elige una sala,
pulsa **Entrar en la sala** y usa **Actualizar mensajes** para leer las novedades. No hace falta
seleccionar una BBS primero. La escritura depende del permiso de la sala. El módem BBS no ofrece estas vistas.

La consola del repetidor permite a su administrador usar
`mc.bbs.announce daily`, `mc.bbs.announce news` o `mc.bbs.announce off`.

## Interfaz

La app imita un terminal de BBS: letra de píxeles propia (`assets/ZephTerm.ttf`), marcos con título, barras de
señal y arte ANSI en color. En una ventana de 1000 px o más, el menú pasa a una columna lateral.

En **Tema** (icono de pantalla) hay siete temas: Fósforo, Ámbar, SysOp ANSI, Micro 64, Teletexto, Papel continuo
y Synthwave. También se pueden quitar las líneas de barrido y cambiar la letra de píxeles por la del sistema.
Todo se guarda en el dispositivo. Los colores están en `app.forma`, un valor por tema.

Con teclado: `1` a `4` cambian de sección (y `5`, Archivos, en la demo), `R` actualiza, `T` cambia de tema y `Esc` vuelve.

- **Novedades** lee lo último de cada tablón solo cuando se pide, para no ocupar la radio.
- **Salas** muestra la sala del propio nodo (leer, escribir y contraseña) y las que oye.
- Los formularios cuentan bytes, porque un mensaje debe caber en una trama LoRa.
- Borrar correo o archivos y rendirse en una partida piden confirmación.

La letra se genera a partir de `unscii-8` (dominio público) y de los iconos de `tools/font/icons.txt`:
`bun tools/font/build-font.ts <unscii-8.ttf> assets/ZephTerm.ttf`.

## Recuperación de rutas

Por el módem BBS, si vence la espera de respuesta, el cliente repite una sola
vez `HELLO`, `NODE`, `LIST` o `READ` con una secuencia nueva. Un cambio de
contacto, una desconexión, un error de escritura BLE o un rechazo de la BBS
cancelan la recuperación. En la terminal los dos intentos de saludo comparten
la cuenta atrás. Los fragmentos tardíos de la primera secuencia no completan la
segunda. Por NUS el cliente no la repite: retransmite el enlace, como se explica
abajo.

Con el firmware de `dev` en ambos extremos, si falta el ACK de la última
solicitud directa y vence su plazo de radio, la siguiente petición B1 al
mismo destino con la misma ruta utiliza descubrimiento por flood. La BBS
devuelve la ruta junto al ACK. El cliente no fuerza un flood si llegó el ACK
y solo se perdió la respuesta. Una ruta válida puede seguir en uso aunque
haya otra más corta.

Por NUS, si no llega ni la confirmación de entrega ni la respuesta en el plazo
que calcula el Companion (entre 4 y 20 s), la misma trama se retransmite, tres
envíos como mucho. Lleva la misma hora, así que la BBS solo la confirma y no
vuelve a ejecutar la orden. Por el módem BBS el cliente no retransmite la trama;
espera la respuesta al menos 45 s. La terminal deja de llamar a una BBS que no
contesta cuando acaba la cuenta atrás.

Las publicaciones, envíos de correo, contraseñas, movimientos y borrados
no se repiten automáticamente como órdenes nuevas. Si falta la respuesta,
comprueba el estado del tablón, buzón o partida antes de repetir la operación.

## Arquitectura en dos capas

1. **`packages/bbs-core/` (TypeScript puro)**
   - Parser y constructor de tramas del protocolo `@B1:` (`HELLO`, `NODE`, `LIST`, `READ`, `POST`, `MAIL_*`, `GAME_*`, `DOOR`, `FEEDS`, `MEDIA_*`).
   - Reensamblado y envío por chunks Base64 (64 B/chunk) con verificación **CRC-16/CCITT** para medios (`/bbs/media/`).
   - Transporte desacoplado (`BbsTransport`):
     - `MockTransport`: modo offline determinista para desarrollar y probar todas las pantallas sin hardware.
     - `NativeBleTransport` + `modules/web/index.js` (y los módulos nativos de Android y Apple en `modules/`): puente Bluetooth (`ble-nus` y `ble-modem`) con caché incremental de contactos por nodo (`zephbbs_ble_cache_<pk>`).
   - En Linux y Windows, Exact solo admite un paquete en Rust sin dependencias: `packages/desktop-ble` pasa las peticiones a `zbbs-ble` (`apps/ble-helper`, con `btleplug`), un programa que va en la misma carpeta que la app. Sin él, la app se queda en la demo.
2. **Host UI (`expo/exact`)**
   - Vistas declarativas en `app.contract` y lógica/fuentes en `app.ts`.
   - Tests E2E declarativos en `app.test.contract`.

---

## Requisitos

1. **Checkout de `expo/exact`** en `../exact` (Exact 2, commit `63fdaeac5` de la rama `exact2-release`):
   ```sh
   git clone https://github.com/expo/exact.git ../exact
   git -C ../exact checkout --detach 63fdaeac5
   ```
   *(También puedes indicar otra ruta con `EXACT=/ruta/a/exact`.)*
2. **Bun 1.4.2** (en `~/.bun-1.4.2/bin/bun`; `exact.mjs` lo detecta automáticamente):
   ```sh
   curl -fsSL https://bun.sh/install | BUN_INSTALL=~/.bun-1.4.2 bash -s bun-v1.4.2
   ```
3. **Rust vía `rustup`** (`~/.cargo/bin`, con `1.100.1` y target `wasm32-unknown-unknown`):
   ```sh
   curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
   ```
4. **Setup inicial en `../exact`** (una sola vez):
   ```sh
   cd ../exact
   BUN=~/.bun-1.4.2/bin/bun PATH="$HOME/.bun-1.4.2/bin:$HOME/.cargo/bin:$PATH" \
     "$HOME/.bun-1.4.2/bin/bun" scripts/exact.mjs setup
   ```
5. **Solo para Android APK** (opcional): Android SDK en `ANDROID_HOME=~/Library/Android/sdk` (`platform-tools`, `build-tools;37.0.0`, `ndk;27.1.12297006`, target Rust `aarch64-linux-android` y `sdkmanager --licenses`).

---

## Levantar en desarrollo (Web + Web Bluetooth)

Asegúrate de tener `~/.bun-1.4.2/bin` y `~/.cargo/bin` en el `PATH`:

```sh
export PATH="$HOME/.bun-1.4.2/bin:$HOME/.cargo/bin:$PATH"

# Servidor de desarrollo con recarga automática en vivo (http://127.0.0.1:8765/)
bun exact.mjs web
```

- Para usar otro puerto: `bun exact.mjs web --port 3000` (o `EXACT_PORT=3000`).
- Abre la URL local en un navegador de escritorio con Web Bluetooth (por ejemplo, **Chrome**, **Edge** o **Arc**).
- En el panel de enlace, elige tu Companion y luego el contacto del repetidor BBS. Antes de publicar o enviar correo, comprueba que el modo indicado sea **BLE** y no **Demo sin conexión**.
- Si el botón está deshabilitado, prueba un navegador compatible. El navegador integrado de Gentle Shell, Safari y Firefox no sirven para el enlace Web Bluetooth de esta app.

---

## Compilar y servir (producción Web / Android)

```sh
export PATH="$HOME/.bun-1.4.2/bin:$HOME/.cargo/bin:$PATH"

# Compilar artefacto estático Web en ./dist
bun exact.mjs web-build --out dist
# o bien: npm run build

# Servir el build estático generado
bun exact.mjs serve dist
# o bien: npm start

# App de Linux o Windows con Bluetooth: el programa auxiliar va junto al ejecutable
# (en Debian y Ubuntu hacen falta pkg-config y libdbus-1-dev)
cargo build --release --manifest-path apps/ble-helper/Cargo.toml
ZBBS_BLE_HELPER=$PWD/apps/ble-helper/target/release/zbbs-ble bun exact.mjs linux --run
# Sin radio, con una BBS de mentira
ZBBS_BLE_HELPER=$PWD/tools/fake-ble-helper.ts bun exact.mjs linux --run

# Compilar un APK de desarrollo sin instalarlo (requiere el Android SDK)
bun exact.mjs android --no-install
```

---

## Web del proyecto

La landing está en `landing/`. Este script la junta con la demo, con las rutas de GitHub Pages:

```sh
bun exact.mjs web-build --out dist
sh tools/landing/build.sh /tmp/zephbbs-web
```

## Publicar una versión

[`release.yml`](.github/workflows/release.yml) compila todas las plataformas en GitHub Actions y crea la release:

1. Escribe las notas en `releases/v0.2.0.md` (sin ese archivo, GitHub las genera con los commits).
2. Ensaya sin publicar: `git push origin HEAD:release-check/0.2.0`. Borra la rama al terminar.
3. Publica: `git tag v0.2.0 && git push origin v0.2.0`. Un sufijo, como `v0.2.0-beta.1`, la marca como preliminar.

Solo se publica si pasan las pruebas y compilan todas las plataformas. El commit de Exact es el que indica `exact.mjs`.

El APK se firma con una clave temporal salvo que existan los secretos `ANDROID_KEYSTORE_BASE64`,
`ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` y `ANDROID_KEY_PASSWORD`. Las apps de Apple y Windows salen sin firmar.

## Tests y verificación

```sh
export PATH="$HOME/.bun-1.4.2/bin:$HOME/.cargo/bin:$PATH"

# Tests unitarios de protocolo y cliente (@B1:, CRC-16, MockTransport, NativeBleTransport)
"$HOME/.bun-1.4.2/bin/bun" install
"$HOME/.bun-1.4.2/bin/bun" test packages/bbs-core

# Enlace Bluetooth de Linux y Windows
cargo test --manifest-path apps/ble-helper/Cargo.toml

# Tests E2E Web de Contract (app.test.contract)
bun exact.mjs test web

# Auditoría completa (build + E2E + contraste + a11y + viewport móvil/escritorio + texto grande)
bun exact.mjs verify web
```

## Cliente de terminal

El cliente de [terminal](apps/tui/README.md) comparte el protocolo con la app. Funciona con un Companion BLE y tiene un modo de demostración sin hardware.

```sh
cd apps/tui
bun install --frozen-lockfile
bun run start:mock
```

## Proyectos relacionados

- [Meshtacore](https://xejarque.github.io/meshtacore-firmware/). Firmware. Parte de Meshtastic y le añade MeshCore en la misma radio, comandos por radio y herramientas para nodos remotos.
- [ZephtaCore](https://xejarque.github.io/ZephtaCore/). Firmware. Parte de ZephCore, compatible con MeshCore, y le añade Meshtastic. Puede alojar una BBS dentro del repetidor.
- [MeshtaCore para Android](https://xejarque.github.io/nexus-android/). App de móvil. Mensajes, nodos y mapa de las dos redes, con diagnóstico de radio y administración de repetidores.
- [RemoteTerm](https://xejarque.github.io/Remote-Terminal-for-MeshCore/). Servidor web. Deja la radio en casa y úsala desde el navegador. Este fork entiende los dos firmwares.
- [zbbs](https://xejarque.github.io/zephbbs-cli/). La misma BBS desde una ventana de terminal.

No está afiliado a MeshCore ni a Meshtastic®, marca registrada de Meshtastic LLC. Licencia [MIT](LICENSE).

## Qué falta para la versión estable

El enlace inicial en **Arc en macOS** se observó con un T1K en modo BLE NUS y una respuesta real `@B1:OK`. Los tests web automatizados corren en demo; no prueban escritura, reconexión ni permisos en hardware.

- [ ] En un entorno de prueba, verificar sincronización de contactos sin caché, lectura y escritura reales, desconexión y reconexión, sin confirmaciones falsas ni envíos duplicados.
- [ ] Verificar recarga, navegación directa, accesibilidad y flujos BBS habilitados en cada navegador y sistema que se anuncie. La interfaz propia de la app debe quedar en español aunque el sistema esté en otro idioma.
- [ ] Para anunciar Android o iOS, compilar cada app y verificar Bluetooth en un teléfono físico. Un APK compilado o un simulador no confirman que el enlace funcione.

- [ ] Para dar por probadas las apps de macOS, Linux y Windows, conectar cada una a una radio real.

La `v0.2.0-beta.3` está publicada como preliminar con estos puntos abiertos, y sus notas lo dicen. No publicar una versión estable ni dar por probada una plataforma hasta cerrar los suyos.
