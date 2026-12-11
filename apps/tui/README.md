# ZBBS · cliente de terminal

Una BBS retro por radio LoRa, desde tu terminal: tablones, correo, boletines y arte ANSI a través de la
malla [MeshCore](https://meshcore.co.uk), sin Internet.

```
 ███████╗██████╗ ██████╗ ███████╗    Nodo:     V43-Repeater [open]
 ╚══███╔╝██╔══██╗██╔══██╗██╔════╝    Enlace:   ble-nus · conectado
   ███╔╝ ██████╔╝██████╔╝███████╗    Correo:   1 sin leer
  ███╔╝  ██╔══██╗██╔══██╗╚════██║    Tablones: 2
 ███████╗██████╔╝██████╔╝███████║    Radio:    SNR 8.5 dB  RSSI -79
 ╚══════╝╚═════╝ ╚═════╝ ╚══════╝    Batería:  4.12 V
     ZephCore  ·  LoRa mesh          Activo:   30m · 5 vecinos
╭──────────────────────────────── inicio · 16 ─────────────────────────────────╮
│                                                                              │
│   ▸ 1   Tablones     Tablones de mensajes: leer y publicar                   │
│     2   Boletines    Avisos oficiales y normas del BBS                       │
│     3   Correo       Correo privado: leer, enviar, borrar                    │
│     4   Medios       Galería de arte ANSI y medios                           │
│     5   Datos        Tiempo, actividad solar y noticias                      │
│     6   Récords      Salón de la fama: mejores puntuaciones                  │
│     7   Usuarios     Usuarios registrados del BBS                            │
│     8   Ajustes      Ajustes: idioma y preferencias                          │
│     n   Novedades    Los últimos mensajes de cada tablón                     │
│     9   Nodo         Mi repetidor: batería, radio y tráfico                  │
│     v   Vecinos      Nodos que oye tu repetidor, con su señal                │
│     t   Trace        Medir el camino a un repetidor, salto a salto           │
│     p   Mapa         Árbol de la malla: por dónde se llega a cada nodo       │
│     h   Gráficas     Evolución de batería, señal y tráfico                   │
│     a   Admin        Configurar tu repetidor (pide su contraseña)            │
│     x   Terminal     Mandar comandos a tu repetidor, con ayuda de cada uno   │
╰──────────────────────────────────────────────────────────────────────────────╯
```

## Instalación

Un solo comando. No necesitas tener nada instalado antes: si falta [Bun](https://bun.sh), lo instala.

**macOS y Linux**

```sh
curl -fsSL https://raw.githubusercontent.com/xejarque/zephbbs-cli/main/install.sh | sh
```

**Windows** (PowerShell)

```powershell
irm https://raw.githubusercontent.com/xejarque/zephbbs-cli/main/install.ps1 | iex
```

Después, abre una terminal nueva:

```sh
zbbs --mock   # probar sin radio
zbbs          # conectar a una BBS real
```

**Actualizar:** vuelve a ejecutar el comando de instalación.

**Desinstalar:** `rm -rf ~/.zbbs ~/.local/bin/zbbs` (en Windows, borra la carpeta `%LOCALAPPDATA%\zbbs`).

## Qué necesitas para usarlo por radio

| Pieza | Para qué |
|---|---|
| Un **Companion MeshCore con Bluetooth** | Es tu radio: el ordenador habla con él por BLE |
| Un **repetidor con la BBS activada** (firmware ZephtaCore) al alcance | Es el servidor de la BBS |

Ambos tienen que usar los mismos parámetros de radio (frecuencia, ancho de banda, SF y CR).

### Preparar el repetidor

En la consola serie del repetidor:

```
set name ZBBS Casa
mc.bbs.enable on
advert
```

> **El nombre debe contener `ZBBS`.** El cliente solo lista esas BBS (así descarta otros nodos de la malla).

La BBS aparece como un contacto propio, `<nombre del repetidor> BBS`. Los administradores del repetidor
son también SysOp de la BBS.

## Cómo se usa

1. `zbbs` busca tu Companion (si hay varios, eliges uno).
2. Aparece la lista de BBS, que se va rellenando sola. Los puntos indican lo cerca que está:
   `●●●` enlace directo, `●●○` uno o dos saltos, `●○○` más lejos.
3. Elige con las flechas y pulsa `Enter`. Oirás el módem mientras conecta.
4. Navega por el menú.

En una terminal ancha (a partir de unas 120 columnas), junto al menú salen paneles con tu repetidor,
sus vecinos y los últimos mensajes.

### Tu repetidor y la malla

En **Nodo** (tecla `9`) eliges tu repetidor de la lista: nunca se elige solo. El que parece alojar la BBS
aparece el primero. Se entra como invitado, sin contraseña.

| Sección | Qué ofrece |
|---|---|
| **Nodo** | Batería, temperatura, señal, ruido, tiempo de aire y paquetes. `c` cambia de repetidor |
| **Vecinos** | Los nodos que oye, con su SNR. `Enter` hace un trace a un repetidor |
| **Trace** | El camino de ida y vuelta a cualquier repetidor, con el SNR de cada salto |
| **Mapa** | Árbol de la malla según las rutas que conoce tu Companion |
| **Gráficas** | Evolución de batería, señal y tráfico. Cada `r` añade una lectura, y se guardan |
| **Admin** | Con la contraseña: ver y cambiar ajustes, mandar un anuncio o reiniciar |
| **Terminal** | Cualquier comando del repetidor, con la explicación de los más usados |

**Con el móvil conectado a la vez:** si tu Companion tiene la segunda conexión Bluetooth (firmware
ZephtaCore compilado con `bbs_modem.conf`), la app entra por ella y el móvil sigue en la principal.
Para usar ahí estas pantallas hace falta un firmware del Companion actualizado.

Si tu repetidor tiene contraseña de invitado, entra por **Admin** con la de administrador.

### Novedades, avisos y sin cobertura

- **Novedades** (`n`) reúne los últimos mensajes de cada tablón.
- Con un repetidor actualizado, los mensajes largos llegan enteros (en varios paquetes). Con uno anterior,
  los de los tablones salen recortados.
- Cada 5 minutos la app mira si hay correo o mensajes nuevos, y avisa con un sonido.
- Lo que lees se guarda en tu ordenador: si la BBS no responde, se muestra la copia y se indica de cuándo es.

### Aspecto

En **Ajustes** puedes elegir tema (fósforo verde, ámbar, azul hielo, synthwave o blanco) y activar el
efecto de monitor CRT.

### Teclas

| Tecla | Acción |
|---|---|
| `↑` `↓` o `j` `k` | Moverse y desplazarse al leer |
| `Enter` o `→` | Abrir |
| `Esc` o `←` | Volver (o dejar de esperar una respuesta) |
| `1`–`9` y letras | En el menú, ir directo a la sección con esa tecla |
| `p` | Publicar en el tablón seleccionado |
| `n` | Escribir un correo (sugiere usuarios: `↑` `↓` para elegir, `Tab` para completar) |
| `d` | Borrar (correo, medios y, si eres SysOp, publicaciones) |
| `/` | Filtrar la lista |
| `:` | Ir a una vista (`:correo`, `:tablones`, `:menu`…) |
| `r` | Refrescar |
| `m` | Ver más, cuando un tablón o una lista tiene más páginas |
| `?` | Ayuda |
| `q` | Salir |

### Opciones

Se pasan después de `zbbs`:

| Opción | Efecto |
|---|---|
| `--mute` | Sin sonidos |
| `--lang es\|en` | Idioma (por defecto, el del sistema) |
| `--device <nombre>` | Conectar a ese Companion sin preguntar |
| `--bbs <nombre>` | Llamar directamente a esa BBS |
| `--mock` | Modo demostración |
| `--help` | Ayuda |

Ejemplo: `zbbs --bbs "ZBBS Casa" --mute`

El idioma también se cambia dentro de la app, en **Ajustes**.

## Compatibilidad

| Sistema | Estado | Notas |
|---|---|---|
| macOS | Probado | Da permiso de Bluetooth a tu terminal: *Ajustes → Privacidad y seguridad → Bluetooth* |
| Linux | Sin probar | Suele requerir `sudo apt install bluez libbluetooth-dev libudev-dev` y `sudo setcap cap_net_raw+eip $(readlink -f $(which bun))`. Sonido con `paplay` o `aplay` |
| Windows 10/11 | Sin probar | Necesita un adaptador Bluetooth LE. Usa Windows Terminal |

## Solución de problemas

| Problema | Qué mirar |
|---|---|
| No encuentra ningún Companion | Bluetooth encendido, permiso concedido y el Companion **no** conectado al móvil u otro programa (salvo que tenga la segunda conexión Bluetooth) |
| No aparece ninguna BBS | El nombre contiene `ZBBS`, `mc.bbs.enable` está en `on` y has mandado `advert` desde el repetidor |
| `NO CARRIER` | La BBS no contesta: acércate, comprueba los parámetros de radio y pulsa `Enter` para reintentar |
| Va lento | Es normal: LoRa envía muy pocos datos por segundo |
| No suena | Revisa el volumen; en Linux instala `pulseaudio-utils` o `alsa-utils` |

## Desarrollo

```sh
git clone https://github.com/xejarque/zephbbs-cli.git
cd zephbbs-cli
bun run setup
bun run demo        # modo demostración
bun run test        # tests
bun run typecheck   # tipos
```

- `apps/tui/` la interfaz de terminal (Bun, TypeScript y [OpenTUI](https://github.com/sst/opentui))
- `packages/bbs-core/` el protocolo `@B1:` y el cliente de la BBS

Los textos se escriben en inglés con `t('…')` y se traducen en `apps/tui/src/i18n.ts`.

## Licencia

MIT
