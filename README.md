# ZephBBS App (`zephbbs-app`)

Cliente Web y móvil (Android / iOS / macOS vía `expo/exact`) para el **Repeater-Native BBS** de [ZephCore / ZephtaCore](../ZephCore) conectado por BLE (`@B1:` protocol) a un Companion MeshCore (p. ej. T1K).

## Arquitectura en dos capas

1. **`bbs-core/` (TypeScript puro)**
   - Parser y constructor de tramas del protocolo `@B1:` (`HELLO`, `NODE`, `LIST`, `READ`, `POST`, `MAIL_*`, `GAME_*`, `DOOR`, `FEEDS`, `MEDIA_*`).
   - Reensamblado y envío por chunks Base64 (64 B/chunk) con verificación **CRC-16/CCITT** para medios (`/bbs/media/`).
   - Transporte desacoplado (`BbsTransport`):
     - `MockTransport`: modo offline determinista para desarrollar y probar todas las pantallas sin hardware.
     - `NativeBleTransport` + `modules/web/index.js`: puente Web Bluetooth (`ble-nus` y `ble-modem`) con caché incremental de contactos por nodo (`zephbbs_ble_cache_<pk>`).
2. **Host UI (`expo/exact`)**
   - Vistas declarativas en `app.contract` y lógica/fuentes en `app.ts`.
   - Tests E2E declarativos en `app.test.contract`.

---

## Requisitos

1. **Checkout de `expo/exact`** en `../exact` (commit `2e399fc48`):
   ```sh
   git clone https://github.com/expo/exact.git ../exact
   git -C ../exact checkout --detach 2e399fc48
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
5. **Solo para Android APK** (opcional): Android SDK en `ANDROID_HOME=~/Library/Android/sdk` (`platform-tools`, `build-tools;36.0.0`, `ndk;27.1.12297006`, target Rust `aarch64-linux-android` y `sdkmanager --licenses`).

---

## Levantar en desarrollo (Web + Web Bluetooth)

Asegúrate de tener `~/.bun-1.4.2/bin` y `~/.cargo/bin` en el `PATH`:

```sh
export PATH="$HOME/.bun-1.4.2/bin:$HOME/.cargo/bin:$PATH"

# Servidor de desarrollo con recarga automática en vivo (http://127.0.0.1:8765/)
bun exact.mjs web
```

- Para usar otro puerto: `bun exact.mjs web --port 3000` (o `EXACT_PORT=3000`).
- Abre la URL en **Chrome** o **Edge** (Web Bluetooth no está disponible en Safari/Firefox) y pulsa **Connect Companion** para emparejar el Companion BLE y seleccionar tu repetidor BBS.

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

# Compilar e instalar APK en Android (requiere Android SDK + dispositivo adb)
bun exact.mjs android
```

---

## Tests y verificación

```sh
export PATH="$HOME/.bun-1.4.2/bin:$HOME/.cargo/bin:$PATH"

# Tests unitarios de protocolo y cliente (@B1:, CRC-16, MockTransport, NativeBleTransport)
"$HOME/.bun-1.4.2/bin/bun" test bbs-core/bbs-core.test.ts

# Tests E2E Web de Contract (app.test.contract)
bun exact.mjs test web

# Auditoría completa (build + E2E + contraste + a11y + viewport móvil/escritorio + texto grande)
bun exact.mjs verify web
```
