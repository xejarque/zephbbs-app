# ZBBS · cliente de terminal

Una BBS retro por radio LoRa, desde tu terminal: tablones, correo, boletines y arte ANSI a través de la
malla [MeshCore](https://meshcore.co.uk), sin Internet.

```
  ZBBS  Demo · conectado                                                                                        F4 Radio · 2 nuevos
 ███████╗██████╗ ██████╗ ███████╗  ╭───────────────────── tablones · 2 ──────────────────────╮ ╭─ Companion · Estado ──────────────╮
 ╚══███╔╝██╔══██╗██╔══██╗██╔════╝  │                                                         │ │ Equipo     Companion de demo      │
   ███╔╝ ██████╔╝██████╔╝███████╗  │    ID   TABLÓN    MENSAJES                              │ │ Radio      —                      │
  ███╔╝  ██╔══██╗██╔══██╗╚════██║  │  ─────────────────────────────────────────────────────  │ │ Batería    —  ·  —                │
 ███████╗██████╔╝██████╔╝███████║  │  ▸ 1    general   2                                     │ │ RX  SNR — · RSSI —                │
 ╚══════╝╚═════╝ ╚═════╝ ╚══════╝  │    2    radio     1                                     │ │ Tráfico    0 tramas observadas    │
     ZephCore  ·  LoRa mesh        │                                                         │ │                                   │
                                   │                                                         │ │                                   │
 BBS                               │                                                         │ ╰───────────────────────────────────╯
│ 1 Tablones                       │                                                         │
  2 Boletines                      │                                                         │ ╭─ Companion · Malla local · RX ────╮
  3 Correo                         │                                                         │ │ Contactos conocidos · 7           │
  4 Novedades                      │                                                         │ │ V43-Repeater ZBBS  directo        │
 Companion                         │                                                         │ │ Canales LoRa  ·  2 nuevos         │
  5 Radio                          │                                                         │ │ #montaña  EA3MNT: Probando la co… │
 Herramientas                      │                                                         │ │ Public  EA3ZEP: 73 desde el repe… │
  6 Explorar                       │                                                         │ ╰───────────────────────────────────╯
  7 Malla                          │                                                         │
  8 Ajustes                        │                                                         │ ╭─ BBS · Estación ──────────────────╮
                                   │                                                         │ │ Estación   V43-Repeater [abierta] │
                                   │                                                         │ │ 2 tablones · 1 sin leer           │
                                   │                                                         │ │ Batería    4.12 V  ·  30m         │
                                   │                                                         │ │ SNR 8.5 dB · RSSI -79 dBm         │
                                   │                                                         │ │ Malla      5 vecinos · directo    │
                                   │                                                         │ ╰───────────────────────────────────╯
                                   │                                                         │
                                   │                                                         │ ╭─ BBS · Actividad de tablones ─────╮
                                   │                                                         │ │ Ver lo último                     │
                                   │                                                         │ ╰───────────────────────────────────╯
                                   ╰─────────────────────────────────────────────────────────╯
 tablones  ·  2 tablones
 <enter> Abrir  <esc> Volver  <p> publicar  <←> Menú  <?> Ayuda  <:> Vista  <r> Refrescar  </> Filtro  <q> Salir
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

> El selector muestra los contactos cuyo nombre contiene `ZBBS`, incluidas las BBS privadas y de solo lectura y las
> alcanzadas por Meshtastic `(MT)`. Un repetidor con firmware anterior (sufijo `BBS`) no aparece hasta actualizarlo.

La BBS aparece como un contacto propio, `<nombre del repetidor> ZBBS`. Los administradores del repetidor
son también SysOp de la BBS.

En Malla, `:mc` muestra vecinos MeshCore y `:mt` consulta las páginas de vecinos Meshtastic del repetidor. Para Meshtastic inicia sesión de administrador con `l`. Elige primero tu repetidor en Nodo.

Para entrar directamente usa `zbbs --salas`. Elige el Companion. La terminal abre
NUS y muestra las salas sin seleccionar ni consultar una BBS. Si tienes otra app
usando NUS, desconéctala primero. Con `:bbs` vuelves a la selección normal.

Desde una BBS con enlace NUS abre `:salas`, selecciona el Room Server, pulsa `l` para entrar y `n` para escribir con permisos. Pulsa `r` para actualizar. Se conservan en memoria hasta 100 mensajes de la sala actual. El envío al Companion no confirma la entrega en la sala.

## Cómo se usa

1. `zbbs` busca tu Companion y te deja elegir incluso si solo encuentra uno.
2. Aparece la lista de BBS, que se va rellenando sola. Los puntos indican lo cerca que está:
   `●●●` enlace directo, `●●○` uno o dos saltos, `●○○` más lejos.
3. Elige con las flechas y pulsa `Enter`. Oirás el módem mientras conecta.
4. La consola abre Tablones en el área de trabajo. Desde ahí, `←` enfoca el menú de la izquierda.
   Elige con `↑` y `↓` y abre con `Enter` o `→`. Desde un lector o una subsección, `←` sube un nivel.
   `Tab` permite cambiar el foco directamente entre el menú y el contenido.

Los paneles permanecen visibles mientras navegas. En una terminal ancha aparecen a la derecha.
En una terminal estrecha se condensan arriba y el menú ocupa temporalmente el área de trabajo.

- **Companion · Estado** muestra el equipo local, la configuración de radio, la batería, la señal
  recibida y el tráfico. En **Malla local** aparecen los contactos conocidos por ese equipo y los
  últimos mensajes de los canales LoRa.
- **BBS · Estación** muestra la estación remota, su acceso, correo, tablones y telemetría.
  **Actividad de tablones** muestra el extracto guardado al consultar Novedades.

Los atajos `1`–`8` siguen el orden del menú y funcionan desde Inicio o con el menú enfocado.
También puedes ir directamente con `:correo`, `:explorar`, `:malla`, etc.

### Radio en directo

Selecciona la **conexión BLE principal** al conectar el Companion. Abre **Radio** con `5` desde
Inicio o desde el menú enfocado, `F4` desde cualquier vista o `:radio`. Usa `↑` y `↓` para elegir un canal, `Enter` para
abrirlo y `n` para escribir. El indicador **F4 Radio** de la cabecera cuenta los mensajes nuevos
de todos los canales. Un canal se marca como leído al abrirlo o al volver a su último mensaje.

La CLI utiliza los canales configurados en el Companion y guarda en memoria los últimos
100 mensajes de cada canal durante la sesión. Los envíos admiten hasta 127 bytes UTF-8.
La indicación «aceptado por el Companion» confirma que el dispositivo aceptó el mensaje
para transmitirlo por radio. Los envíos sin confirmación conservan el borrador en la sesión.

La conexión principal admite un cliente. Si el móvil está conectado, usa la segunda
conexión para la BBS y las herramientas compatibles de Malla. La versión actual de esa conexión
no ofrece chat de canales.

### Tu repetidor y la malla

En **Nodo** (tecla `9`) eliges tu repetidor de la lista: nunca se elige solo. El que parece alojar la BBS
aparece el primero. Se entra como invitado, sin contraseña.

| Sección | Qué ofrece |
|---|---|
| **Nodo** | Batería, temperatura, señal, ruido, tiempo de aire y paquetes. `c` cambia de repetidor |
| **Vecinos** | Los nodos que oye, con su SNR. `Enter` hace un trace a un repetidor |
| **Trace** | El camino de ida y vuelta a cualquier repetidor, con el SNR de cada salto |
| **Mapa** | Árbol de la malla según las rutas que conoce tu Companion |
| **Gráficas** | Batería, señal y tráfico entre lecturas, con valores actuales y extremos. Cada `r` añade una lectura |
| **Admin** | Con la contraseña: ver y cambiar ajustes, mandar un anuncio o reiniciar |
| **Terminal** | Cualquier comando del repetidor, con la explicación de los más usados |

**Con el móvil conectado a la vez:** si tu Companion tiene la segunda conexión Bluetooth (firmware
ZephtaCore compilado con `bbs_modem.conf`), al conectar la app te pregunta por cuál entrar. Con la
segunda, que sale marcada, la principal queda libre para el móvil. Para usar ahí estas pantallas hace
falta un firmware del Companion actualizado.

Si tu repetidor tiene contraseña de invitado, entra por **Admin** con la de administrador.

### Novedades, avisos y sin cobertura

- **Novedades** (`n`) reúne los últimos mensajes de cada tablón.
- Con un repetidor actualizado, los mensajes largos llegan enteros (en varios paquetes). Con uno anterior,
  los de los tablones salen recortados.
- Cada 5 minutos la app mira si hay correo o mensajes nuevos, y avisa con un sonido.
- Si la BBS no responde, se muestra la copia local con su antigüedad. El correo privado solo se conserva en memoria durante la sesión. Al abrir cada caché, la app elimina las copias de correo de versiones anteriores.

- Al publicar o escribir correo, un contador muestra los bytes usados y el máximo. Si el envío falla, el texto
  reaparece al volver a abrir el mismo formulario durante la sesión.
- Si se corta el Bluetooth, la siguiente petición vuelve a conectar con el mismo Companion, por la misma conexión
  y con la misma BBS.

### Aspecto

En **Ajustes** encontrarás **Idioma**, **Tema** y **Pantalla**. El punto `●` indica el idioma y
el tema en uso. Pulsa `Enter` sobre una opción para aplicarla. En **Pantalla**, `Enter` alterna el
efecto CRT y la fila muestra su estado.

### Teclas

| Tecla | Acción |
|---|---|
| `Tab` | Alternar el foco entre secciones y área de trabajo |
| `↑` `↓` o `j` `k` | Seleccionar filas o desplazar la lectura |
| `Enter` o `→` | Abrir |
| `←` | Subir un nivel o enfocar el menú desde la raíz de la sección |
| `Esc` | Volver (o dejar de esperar una respuesta) |
| `1`–`8` | Abrir una sección desde Inicio o con el menú enfocado |
| `F4` | Abrir Radio |
| `p` | Publicar en el tablón seleccionado |
| `n` | Escribir en el canal abierto o redactar un correo. En Inicio, abre Novedades |
| `d` | Borrar (correo, medios y, si eres SysOp, publicaciones) |
| `/` | Filtrar la lista |
| `:bbs` | Desconectar y elegir de nuevo la placa Bluetooth y la BBS |
| `Tab` al escribir | Completar con la primera sugerencia. `Intro` envía lo que has escrito, o la sugerencia elegida con `↑` `↓` |
| `Ctrl+C` | Colgar y salir |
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
| `--salas` | Abrir las salas por NUS sin elegir una BBS |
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
