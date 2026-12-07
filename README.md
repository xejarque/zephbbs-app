# ZephBBS Mobile App (`zephbbs-app`)

Cliente móvil (Android — objetivo Samsung S24 Ultra — + Web/macOS para desarrollo rápido) para el **Repeater-Native BBS** de [ZephCore / ZephtaCore](../ZephCore) conectado al canal dual-BLE BBS del Companion (`@B1:` protocol).

## Arquitectura en dos capas

1. **`bbs-core/` (TypeScript puro)**
   - Parser y constructor de tramas del protocolo `@B1:` (`SYNC`, `LIST`, `READ`, `POST`, `MAIL_*`, `CHESS_*`, `CHECKERS_*`, `DOOR_*`, `FEEDS`, `MEDIA_*`).
   - Reensamblado y envío por chunks Base64 (64 B/chunk) con verificación **CRC-16/CCITT** para medios (`/bbs/media/`).
   - Interfaz `BbsTransport` desacoplada del framework UI:
     - `MockTransport`: modo offline determinista para desarrollar y testear todas las pantallas sin hardware.
     - `BleTransport`: conectado al servicio GATT dual-BLE del Companion (o Web Bluetooth en navegador).
2. **Host UI + módulo nativo (`expo/exact`)**
   - Vistas declarativas en **Contract** (`app.contract`) + datos en TypeScript (`app.ts` / Hermes en nativo).
   - Módulo nativo BLE para Android en `modules/android/Module.kt` (`exact.app.Module : ExactModule()`) con permiso declarativo `device.bluetooth` (`BLUETOOTH_CONNECT` + `CompanionDeviceManager` en Android 12+).

## Estado del spike técnico

- **Checkout de `expo/exact`**: clonado en `/Users/xavier.ejarque/git/exact`.
- **Requisitos pendientes en este Mac** antes de ejecutar `bun scripts/exact.mjs setup` y compilar APK para S24 Ultra:
  1. **Bun 1.4.2** (actualmente `1.3.14` en PATH; `exact` fija `bun@1.4.2`):
     ```sh
     curl -fsSL https://bun.sh/install | BUN_INSTALL=~/.bun-1.4.2 bash -s bun-v1.4.2
     ```
  2. **Rust vía `rustup`** (actualmente `rustc 1.99.1` por Homebrew sin `rustup`; `exact` fija `1.100.1` + target `wasm32-unknown-unknown` + target `aarch64-linux-android`):
     ```sh
     curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
     ```
  3. **Android SDK (`ANDROID_HOME=~/Library/Android/sdk`)**: ya existe `sdkmanager`/`avdmanager` de Homebrew, pero falta instalar `platform-tools` (`adb`), `platforms;android-37.2` (o SDK 36/37 según `setup`), `build-tools;36.0.0` y `ndk;27.1.12297006`, además de aceptar licencias (`sdkmanager --licenses`).
  4. Luego ejecutar en `/Users/xavier.ejarque/git/exact`:
     ```sh
     BUN=~/.bun-1.4.2/bin/bun bun scripts/exact.mjs setup
     ```
