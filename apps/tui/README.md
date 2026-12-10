# zephbbs-tui

Cliente de terminal retro (verde fosforo, navegacion tipo k9s) para ZephBBS.
Bun + TypeScript + [OpenTUI](https://github.com/sst/opentui). Reutiliza `packages/bbs-core`
(protocolo y cliente); solo el transport BLE es propio (`src/noble-ble-transport.ts`, noble).

## Uso

```sh
cd apps/tui
bun install
bun run start:mock                  # contra el BBS simulado, sin hardware
bun run start                       # BLE real: escanea, elige Companion, conecta
bun run src/main.ts --device Zeph --bbs Repeater   # filtros por nombre
bun run src/main.ts --lang en       # fuerza el idioma (es | en)
bun test && bun run typecheck
```

En macOS la terminal necesita permiso de Bluetooth (Ajustes > Privacidad y seguridad > Bluetooth).

## Idioma y ajustes

La interfaz esta en espanol e ingles. Se cambia desde la app: menu de inicio, tecla `9`
(o `:ajustes`) y se elige Automatico / Espanol / English con `Enter`. Se aplica al instante y se
guarda en `~/.config/zephbbs-tui/config.json` (`$XDG_CONFIG_HOME` o `$ZEPHBBS_CONFIG` lo cambian).

Orden de prioridad al arrancar: `--lang es|en`, la variable `ZEPHBBS_LANG`, lo guardado en Ajustes,
`LC_ALL` / `LC_MESSAGES` / `LANG` (si son un idioma real, no `C`/`POSIX`), el idioma de macOS
(`AppleLanguages`) y, si no se detecta nada, espanol. Otros idiomas caen a ingles. `--lang` y
`ZEPHBBS_LANG` mandan siempre sobre lo guardado (la app lo avisa al cambiar el idioma).

Las vistas aceptan nombre en ambos idiomas (`:correo` o `:mail`, `:tablones` o `:boards`, `:inicio`...).
Para anadir textos: se envuelven con `t('English text')` y se agrega su traduccion en `src/i18n.ts`;
`src/i18n.test.ts` falla si falta alguna.

## Teclas

| Tecla | Accion |
|---|---|
| `↑`/`↓` o `j`/`k`, `Home`/`End` o `g`/`G`, PgUp/PgDn | mover / desplazar al leer |
| `→` o `Enter` / `←` o `Esc` | abrir / volver (como k9s) |
| `1`-`9` (en el menu) | ir directo a esa seccion |
| `:menu` | volver al menu de inicio |
| `:vista` | cambiar de vista: `boards`, `bulletins`, `mail`, `media`, `feeds`, `games`, `hof`, `users`, `settings` |
| `/texto` | filtrar filas (`Esc` limpia) |
| `r`, `?`, `q` | refrescar, ayuda, salir |
| segun vista | `p` postear (boards), `n` nuevo mail, `d` borrar (mail, media) |

## Estructura

- `src/i18n.ts` traducciones (`t()`), deteccion de idioma
- `src/app.ts` layout, teclado y prompt de una linea (comandos, filtro, argumentos de acciones)
- `src/views.ts` vistas de datos y sus acciones; para anadir una, solo hay que anadirla a `VIEWS`
- `src/ble-session.ts` escaneo, eleccion de dispositivo y contacto del repetidor
- `src/noble-ble-transport.ts` transport BLE de escritorio sobre `GattBbsTransport`
