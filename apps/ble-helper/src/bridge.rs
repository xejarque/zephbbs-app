//! El enlace con el Companion, sin radio: recibe las peticiones de la app, lo que oye la radio y
//! los plazos que vencen, y deja en `out` lo que hay que hacer. Contesta a las mismas operaciones y con
//! los mismos campos que `modules/web/index.js` y `modules/apple/Module.swift`.
//!
//! Cada petición se contesta una sola vez. Al caer el enlace fallan juntas la conexión pendiente, la
//! consulta en curso y las que esperan. Los avisos de un intento anterior se descartan por su número.

use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, VecDeque};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Wire {
    Modem,
    Nus,
}

impl Wire {
    fn name(self) -> &'static str {
        match self {
            Wire::Modem => "ble-modem",
            Wire::Nus => "ble-nus",
        }
    }
}

/// Lo que el enlace pide a quien lo mueve.
#[derive(Debug, PartialEq)]
pub enum Out {
    Reply(u64, Value),
    Fail(u64, String),
    /// Cambió algo que la app mira: `ble` (el estado) o `ble-ready` (si hay enlace listo).
    Changed(&'static str),
    Scan(u64),
    Connect(u64, String),
    /// Deja de buscar y suelta el equipo, si lo hay.
    Drop,
    Write(u64, u64, Vec<u8>),
    Timer(u64, u64),
}

/// Lo que cuenta la radio, con el número del intento al que pertenece.
#[derive(Debug)]
pub enum Radio {
    Found { id: String, name: String },
    /// Avisos activados: ya se puede escribir.
    Ready(Wire),
    Frame(Vec<u8>),
    Written(u64, Result<(), String>),
    Lost(String),
}

enum Due {
    Pick(u64),
    Connect(u64),
    Sync(u64),
    Write(u64),
    Reply(u64),
    /// Volver a enviar la consulta, por su número, si no consta que llegó.
    Retry(u64),
}

#[derive(Clone, Copy, PartialEq)]
enum After {
    Nothing,
    Handshake,
    Snapshot(u64),
    Empty(u64),
    Advert(u64),
}

struct Write {
    bytes: Vec<u8>,
    after: After,
    /// La petición que falla si no sale, si la hay.
    asked: Option<u64>,
    /// La consulta que lleva, por su número.
    line: Option<u64>,
}

struct Line {
    token: u64,
    asked: u64,
    seq: i64,
    contact: String,
    bytes: Vec<u8>,
    timeout: u64,
}

struct Waiting {
    line: Line,
    armed: bool,
    round: u64,
    parts: BTreeMap<usize, String>,
    count: usize,
    // Solo en NUS: los intentos de la consulta y sus acuses.
    sends: u8,
    acks: Vec<[u8; 4]>,
    confirmed: bool,
    /// Ya no se retransmite.
    done: bool,
    /// Llegó la hora pedida justo antes: lo que venga responde a la consulta.
    fenced: bool,
    awaiting_sent: bool,
}

const NO_LINK: &str = "El Companion no está conectado por Bluetooth.";
const MOVED: &str = "El contacto del repetidor BBS cambió antes del envío.";
const BAD_LINE: &str = "Trama o secuencia BBS no válida para esta conexión.";
const FULL: &str = "La cola de escrituras Bluetooth está llena.";
const QUEUE: usize = 32;
/// Lo que puede pasar sin que llegue ningún contacto; una lista larga tarda más en total.
const SYNC_MS: u64 = 30_000;
const WRITE_MS: u64 = 8_000;
/// Las primeras escrituras esperan a que se teclee el PIN del emparejamiento.
const PAIRING_MS: u64 = 60_000;
/// Por NUS una consulta sale tres veces como mucho, esperando lo que estime el Companion.
const MAX_SENDS: u8 = 3;
const RETRY_MIN_MS: u64 = 4_000;
const RETRY_MAX_MS: u64 = 20_000;
const RETRY_MARGIN_MS: u64 = 5_000;
/// Una consulta entregada: la BBS aún puede tener que repetir una respuesta perdida.
const CONFIRMED_WAIT_MS: u64 = 30_000;

const SYSOP: [&str; 13] = [
    "SysOp OK.",
    "Solo SysOp.",
    "SysOp only.",
    "Error al publicar (tablero lleno o invalido).",
    "Post failed (invalid board or full).",
    "Acceso denegado: usuario baneado.",
    "Access denied: banned user.",
    "Espera un poco (limite de envio).",
    "Slow down (rate limit).",
    "BBS privada. Envia: /pass <clave>",
    "Private BBS. Send: /pass <key>",
    "Comando invalido. Envia ? o /menu.",
    "Invalid command. Send ? or /menu.",
];

#[derive(Default)]
pub struct Bridge {
    pub out: Vec<Out>,
    timers: HashMap<u64, Due>,
    next: u64,
    /// El intento de conexión, que vive mientras dura su enlace: es el `connectionId` de la app.
    attempt: Option<u64>,
    attempts: u64,
    picking: bool,
    devices: Vec<(String, String)>,
    connect_asked: Option<u64>,
    wire: Option<Wire>,
    connected: bool,
    syncing: bool,
    sync: u64,
    /// Llegaron contactos desde que se miró el plazo de la sincronización.
    sync_alive: bool,
    awaiting_self: bool,
    name: String,
    selected: String,
    contacts: BTreeMap<String, String>,
    nodes: BTreeMap<String, String>,
    radio_on: bool,
    frames: VecDeque<String>,
    progress: usize,
    writes: VecDeque<Write>,
    writing: Option<(u64, Write)>,
    lines: VecDeque<Line>,
    waiting: Option<Waiting>,
    last_time: u32,
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

/// El nombre de un contacto: hasta 32 bytes, acabado en cero.
fn contact_name(bytes: &[u8]) -> String {
    let field = &bytes[100..132];
    let end = field.iter().position(|b| *b == 0).unwrap_or(32);
    text(&field[..end])
}

/// Las BBS de ZephtaCore se llaman «<repetidor> ZBBS», por MeshCore y por Meshtastic «(MT)».
pub fn is_bbs(name: &str) -> bool {
    name.to_lowercase().contains("zbbs")
}

fn contact_key(raw: &str) -> Option<String> {
    (raw.len() == 12 && raw.bytes().all(|b| b.is_ascii_hexdigit())).then(|| raw.to_lowercase())
}

/// Un entero sin ceros delante y de `digits` cifras como mucho.
fn plain_number(raw: &str, digits: usize) -> bool {
    !raw.is_empty() && raw.len() <= digits && !raw.starts_with('0') && raw.bytes().all(|b| b.is_ascii_digit())
}

fn line_is_valid(line: &str, seq: i64) -> bool {
    match seq {
        -1 => line == "/sys poll",
        0 => line
            .strip_prefix("/sys del ")
            .and_then(|rest| rest.split_once(' '))
            .is_some_and(|(board, post)| plain_number(board, 3) && plain_number(post, 10)),
        _ => line.starts_with("@B1:") && line.split(':').nth(2) == Some(seq.to_string().as_str()),
    }
}

impl Bridge {
    fn token(&mut self) -> u64 {
        self.next += 1;
        self.next
    }

    fn after(&mut self, ms: u64, due: Due) {
        let token = self.token();
        self.timers.insert(token, due);
        self.out.push(Out::Timer(token, ms));
    }

    fn fail(&mut self, asked: u64, why: &str) {
        self.out.push(Out::Fail(asked, why.into()));
    }

    fn signal(&mut self) {
        self.out.push(Out::Changed("ble"));
        self.out.push(Out::Changed("ble-ready"));
    }

    pub fn snapshot(&self) -> Value {
        let mut contacts: Vec<_> = self.contacts.iter().collect();
        contacts.sort_by_cached_key(|(key, name)| (!is_bbs(name), name.to_lowercase(), key.to_string()));
        let syncing = if self.syncing {
            format!("Sincronizando contactos ({})…", self.contacts.len())
        } else {
            String::new()
        };
        json!({
            "supported": true, "multipart": true, "connected": self.connected,
            "mode": self.wire.unwrap_or(Wire::Modem).name(),
            "connectionId": if self.connected { self.attempt.unwrap_or(0) } else { 0 },
            "deviceName": self.name, "selectedContactPk": self.selected,
            "selectedContactName": self.contacts.get(&self.selected).cloned().unwrap_or_default(),
            "syncingContacts": self.syncing, "syncProgressText": syncing, "bleTrace": "",
            "contacts": contacts.iter().map(|(key, name)| json!({ "pkHex": key, "name": name })).collect::<Vec<_>>(),
            "picking": self.picking,
            "devices": self.devices.iter().map(|(id, name)| json!({ "id": id, "name": name })).collect::<Vec<_>>(),
        })
    }

    // Peticiones de la app

    pub fn handle(&mut self, asked: u64, request: &Value, now: u32) {
        match request["op"].as_str().unwrap_or_default() {
            "ble_status" => self.out.push(Out::Reply(asked, self.snapshot())),
            "ble_connect" => self.connect(asked),
            "ble_pick" => self.pick(asked, request["id"].as_str().unwrap_or_default()),
            "ble_pick_cancel" => {
                if self.picking {
                    self.down("Se canceló la selección de Bluetooth.");
                }
                self.out.push(Out::Reply(asked, self.snapshot()));
            }
            "ble_disconnect" => {
                if self.attempt.is_some() {
                    self.down("Se cerró la conexión Bluetooth.");
                }
                self.out.push(Out::Reply(asked, self.snapshot()));
            }
            _ if !self.connected && request["op"] != "ble_refresh_contacts" => self.fail(asked, NO_LINK),
            "ble_select_contact" => match request["pkHex"].as_str().and_then(contact_key) {
                Some(key) => {
                    if let Some(waiting) = self.waiting.as_mut() {
                        waiting.done |= waiting.line.contact != key;
                    }
                    self.selected = key;
                    self.signal();
                    self.out.push(Out::Reply(asked, self.snapshot()));
                }
                None => self.fail(asked, "Elige un contacto BBS válido."),
            },
            "ble_refresh_contacts" => {
                if !self.connected || self.syncing {
                    self.out.push(Out::Reply(asked, self.snapshot()));
                    return;
                }
                if self.writes.len() >= QUEUE {
                    self.fail(asked, FULL);
                    return;
                }
                self.begin_sync();
                let list = if self.wire == Some(Wire::Modem) { 0x01 } else { 0x04 };
                self.enqueue(vec![list], After::Snapshot(asked), Some(asked), None);
            }
            "ble_send_advert" => {
                if self.wire == Some(Wire::Modem) {
                    self.out.push(Out::Reply(asked, json!({ "ok": true, "message": "El módem BBS no necesita anuncios." })));
                    return;
                }
                let flood = u8::from(request["flood"] == true);
                self.enqueue(vec![0x07, flood], After::Advert(asked), Some(asked), None);
            }
            "ble_radio" => self.radio_request(asked, request),
            "ble_send_and_wait" => self.send_line(asked, request, now),
            _ => self.fail(asked, "Operación Bluetooth no compatible."),
        }
    }

    fn connect(&mut self, asked: u64) {
        if self.connected {
            // «Cambiar o reconectar»: se suelta el actual y se vuelve a elegir.
            self.down("Se cerró la conexión Bluetooth para cambiar de Companion.");
        }
        if self.attempt.is_some() {
            self.fail(asked, "Espera a que termine la operación Bluetooth anterior.");
            return;
        }
        self.attempts += 1;
        let id = self.attempts;
        self.attempt = Some(id);
        self.connect_asked = Some(asked);
        self.picking = true;
        self.out.push(Out::Scan(id));
        self.after(90_000, Due::Pick(id));
        self.out.push(Out::Changed("ble"));
    }

    fn pick(&mut self, asked: u64, id: &str) {
        let Some((id, name)) = self.devices.iter().find(|d| self.picking && d.0 == id).cloned() else {
            self.fail(asked, "La selección Bluetooth ya no está disponible.");
            return;
        };
        let attempt = self.attempt.unwrap_or(0);
        self.picking = false;
        self.devices.clear();
        self.name = name;
        self.out.push(Out::Connect(attempt, id));
        // Emparejar por primera vez incluye escribir el PIN en el aviso del sistema.
        self.after(60_000, Due::Connect(attempt));
        self.out.push(Out::Changed("ble"));
        self.out.push(Out::Reply(asked, self.snapshot()));
    }

    fn radio_request(&mut self, asked: u64, request: &Value) {
        if self.wire != Some(Wire::Nus) || self.syncing || request["connectionId"].as_u64() != self.attempt {
            self.fail(asked, NO_LINK);
            return;
        }
        if request["list"] == true {
            let nodes: Vec<_> = self.nodes.values().collect();
            self.out.push(Out::Reply(asked, json!({ "nodes": nodes })));
            return;
        }
        let Some(raw) = request["frame"].as_array() else {
            let frames: Vec<_> = self.frames.drain(..).collect();
            self.out.push(Out::Reply(asked, json!({ "frames": frames })));
            return;
        };
        let bytes: Vec<u8> = raw.iter().filter_map(|b| b.as_u64()?.try_into().ok()).collect();
        if bytes.len() != raw.len() || bytes.len() > 153 || !matches!(bytes.first(), Some(2 | 26 | 50)) {
            self.fail(asked, "Trama no válida.");
            return;
        }
        if bytes[0] == 26 {
            self.radio_on = true;
            self.frames.clear();
        }
        self.enqueue(bytes, After::Empty(asked), Some(asked), None);
    }

    // La radio

    pub fn radio(&mut self, attempt: u64, event: Radio) {
        if self.attempt != Some(attempt) {
            return;
        }
        match event {
            Radio::Found { id, name } => self.found(id, name),
            Radio::Ready(wire) if !self.connected && !self.syncing => {
                self.wire = Some(wire);
                self.begin_sync();
                if wire == Wire::Modem {
                    self.enqueue(vec![0x03], After::Nothing, None, None);
                    self.enqueue(vec![0x01], After::Handshake, None, None);
                } else {
                    self.awaiting_self = true;
                    self.enqueue(vec![0x01, 3, 0, 0, 0, 0, 0, 0x5a], After::Handshake, None, None);
                }
            }
            Radio::Ready(_) => {}
            Radio::Frame(bytes) if bytes.is_empty() => {}
            Radio::Frame(bytes) if self.wire == Some(Wire::Modem) => self.modem(&bytes),
            Radio::Frame(bytes) => self.nus(&bytes),
            Radio::Written(token, result) => self.written(token, result),
            Radio::Lost(why) => self.down(&why),
        }
    }

    fn found(&mut self, id: String, name: String) {
        if !self.picking {
            return;
        }
        let clean: String = name.chars().filter(|c| !c.is_control()).take(48).collect();
        let label = if clean.trim().is_empty() { "Companion sin nombre".to_string() } else { clean.trim().to_string() };
        let unnamed = clean.trim().is_empty();
        match self.devices.iter().position(|d| d.0 == id) {
            // El nombre suele llegar en un segundo anuncio.
            Some(at) if self.devices[at].1 == label || unnamed => return,
            Some(at) => self.devices[at].1 = label,
            None if self.devices.len() < 12 => self.devices.push((id, label)),
            None => return,
        }
        self.out.push(Out::Changed("ble"));
    }

    pub fn timer(&mut self, token: u64) {
        match self.timers.remove(&token) {
            Some(Due::Pick(id)) if self.attempt == Some(id) && self.picking => {
                self.down("No se eligió ningún Companion a tiempo.");
            }
            Some(Due::Connect(id)) if self.attempt == Some(id) && !self.connected => {
                self.down("No se pudo conectar con el Companion a tiempo.");
            }
            Some(Due::Sync(id)) if self.syncing && self.sync == id => {
                // Sin conexión aún manda el plazo de conectar, que incluye teclear el PIN.
                if std::mem::take(&mut self.sync_alive) || !self.connected {
                    self.after(SYNC_MS, Due::Sync(id));
                } else {
                    self.down("El Companion no terminó de sincronizar los contactos a tiempo.");
                }
            }
            Some(Due::Write(id)) if self.writing.as_ref().is_some_and(|w| w.0 == id) => {
                self.down("La escritura Bluetooth no terminó a tiempo.");
            }
            Some(Due::Reply(round)) if self.waiting.as_ref().is_some_and(|w| w.round == round) => {
                if let Some(late) = self.waiting.take() {
                    let why = format!("El Companion no respondió a tiempo (secuencia {}).", late.line.seq);
                    self.out.push(Out::Fail(late.line.asked, why));
                }
                self.pump_line();
            }
            Some(Due::Retry(token)) => self.resend(token),
            _ => {}
        }
    }

    /// Acaba con todo lo que haya en marcha y lo dice una vez.
    pub fn down(&mut self, why: &str) {
        let failed: Vec<u64> = (self.connect_asked.take().into_iter())
            .chain(self.waiting.take().map(|w| w.line.asked))
            .chain(self.lines.drain(..).map(|l| l.asked))
            .chain(self.writing.take().and_then(|(_, w)| w.asked))
            .chain(self.writes.drain(..).filter_map(|w| w.asked))
            .collect();
        let old = std::mem::take(self);
        *self = Bridge { out: old.out, next: old.next, attempts: old.attempts, last_time: old.last_time, ..Bridge::default() };
        self.out.push(Out::Drop);
        for asked in failed {
            self.fail(asked, why);
        }
        self.signal();
    }

    // Contactos

    fn begin_sync(&mut self) {
        self.syncing = true;
        self.contacts.clear();
        self.nodes.clear();
        self.sync_alive = false;
        self.progress = 0;
        self.sync = self.token();
        self.signal();
        self.after(SYNC_MS, Due::Sync(self.sync));
    }

    fn finish_sync(&mut self) {
        if !self.syncing {
            return;
        }
        self.syncing = false;
        if !self.contacts.contains_key(&self.selected) {
            self.selected.clear();
        }
        self.signal();
        self.sync_next();
    }

    /// Avisa al ver una BBS o cada cuarenta contactos, no con cada uno.
    fn note_progress(&mut self, named: bool) {
        if named || self.contacts.len() >= self.progress + 40 {
            self.progress = self.contacts.len();
            self.out.push(Out::Changed("ble"));
        }
    }

    fn sync_next(&mut self) {
        if self.connected && self.wire == Some(Wire::Nus) && !self.syncing {
            self.enqueue(vec![0x0a], After::Nothing, None, None);
        }
    }

    // Escrituras, de una en una

    fn enqueue(&mut self, bytes: Vec<u8>, after: After, asked: Option<u64>, line: Option<u64>) {
        if self.writes.len() >= QUEUE {
            match asked {
                Some(asked) => self.fail(asked, FULL),
                None => self.down(FULL),
            }
            return;
        }
        self.writes.push_back(Write { bytes, after, asked, line });
        self.pump();
    }

    fn pump(&mut self) {
        while self.writing.is_none() {
            let Some(write) = self.writes.pop_front() else { return };
            if let Some(token) = write.line {
                // La consulta empieza a esperar cuando sale de verdad, y solo si la BBS elegida es la misma.
                let Some(waiting) = self.waiting.as_mut().filter(|w| w.line.token == token) else { continue };
                // Una retransmisión que dejó de hacer falta mientras esperaba se descarta sin fallar.
                if waiting.sends > 1 && (waiting.done || waiting.line.contact != self.selected) {
                    // No llegó a escribirse: el siguiente SENT o ERR no es de la consulta.
                    waiting.awaiting_sent = false;
                    continue;
                }
                if waiting.line.contact != self.selected {
                    self.line_failed(token, MOVED);
                    continue;
                }
                waiting.armed = true;
                self.expect_reply(0);
            }
            let token = self.token();
            let attempt = self.attempt.unwrap_or(0);
            self.out.push(Out::Write(attempt, token, write.bytes.clone()));
            self.writing = Some((token, write));
            self.after(if self.connected { WRITE_MS } else { PAIRING_MS }, Due::Write(token));
        }
    }

    fn written(&mut self, token: u64, result: Result<(), String>) {
        if self.writing.as_ref().map(|w| w.0) != Some(token) {
            return;
        }
        let Some((_, write)) = self.writing.take() else { return };
        if let Err(why) = result {
            // Una retransmisión que no sale no anula la espera de los envíos anteriores.
            if write.line.is_some() {
                if let Some(waiting) = self.waiting.as_mut().filter(|w| w.sends > 1) {
                    waiting.awaiting_sent = false;
                    return self.pump();
                }
            }
            match (write.line, write.asked) {
                (Some(line), _) => self.line_failed(line, &why),
                (None, Some(asked)) => {
                    self.fail(asked, &why);
                    // Sin la petición de contactos no hay lista ni forma de saber cuál queda.
                    if matches!(write.after, After::Snapshot(_)) {
                        return self.down(&why);
                    }
                }
                (None, None) => return self.down(&why),
            }
            return self.pump();
        }
        match write.after {
            After::Nothing => {}
            After::Handshake => {
                self.connected = true;
                // La sincronización dispone de su plazo entero desde aquí, no desde antes del PIN.
                self.sync_alive = true;
                self.signal();
                if let Some(asked) = self.connect_asked.take() {
                    self.out.push(Out::Reply(asked, self.snapshot()));
                }
                // Los contactos pudieron llegar antes que esta confirmación.
                self.sync_next();
            }
            After::Snapshot(asked) => self.out.push(Out::Reply(asked, self.snapshot())),
            After::Empty(asked) => self.out.push(Out::Reply(asked, json!({}))),
            After::Advert(asked) => {
                self.out.push(Out::Reply(asked, json!({ "ok": true, "message": "Anuncio enviado desde el Companion." })));
            }
        }
        self.pump();
    }

    // Tramas del Companion

    fn modem(&mut self, bytes: &[u8]) {
        let n = bytes.len();
        match bytes[0] {
            0x84 if n >= 8 && 8 + usize::from(bytes[7]) <= n => {
                let label = text(&bytes[8..8 + usize::from(bytes[7])]);
                if !label.is_empty() {
                    self.name = label;
                    self.out.push(Out::Changed("ble"));
                }
            }
            0x81 if self.syncing && n >= 3 => {
                self.sync_alive = true;
                let mut at = 3;
                let mut page = Vec::new();
                for _ in 0..bytes[2] {
                    if at + 8 > n || at + 8 + usize::from(bytes[at + 7]) > n {
                        return;
                    }
                    let end = at + 8 + usize::from(bytes[at + 7]);
                    page.push((hex(&bytes[at..at + 6]), text(&bytes[at + 8..end])));
                    at = end;
                }
                let named = page.iter().any(|(_, name)| is_bbs(name));
                for (key, name) in page {
                    let name = if name.is_empty() { key.clone() } else { name };
                    self.contacts.insert(key, name);
                }
                if bytes[1] != 0 {
                    self.finish_sync();
                } else {
                    self.note_progress(named);
                }
            }
            // El Companion no ha transmitido la consulta: se dice ya, sin esperar la respuesta.
            0x82 if n >= 2 && bytes[1] != 0 => {
                let Some(token) = self.waiting.as_ref().filter(|w| w.armed).map(|w| w.line.token) else { return };
                self.line_failed(token, match bytes[1] {
                    1 => "El Companion no tiene ese contacto BBS. Actualiza los contactos y vuelve a elegirlo.",
                    2 => "El Companion no pudo enviar el mensaje por LoRa.",
                    _ => "El Companion no aceptó el mensaje BBS.",
                });
            }
            0x83 if n >= 13 && 13 + usize::from(bytes[12]) <= n => {
                self.deliver(&text(&bytes[13..13 + usize::from(bytes[12])]), &hex(&bytes[1..7]));
            }
            _ => {}
        }
    }

    fn nus(&mut self, bytes: &[u8]) {
        let n = bytes.len();
        let kind = match bytes[0] {
            7 if n > 8 => bytes[8],
            16 if n > 11 => bytes[11],
            _ => 0,
        };
        // La hora va delante de cada consulta: lo que responde a una escritura anterior llega antes que ella.
        if bytes[0] == 0x09 {
            if let Some(waiting) = self.waiting.as_mut() {
                waiting.fenced = true;
            }
            return;
        }
        if matches!(bytes[0], 0x01 | 0x06) && self.waiting.as_ref().is_some_and(|w| w.fenced && w.awaiting_sent) {
            return self.line_sent(bytes);
        }
        if bytes[0] == 0x82 && n >= 5 {
            self.confirm(&bytes[1..5]);
        }
        if self.radio_on && (matches!(bytes[0], 1 | 6 | 0x85 | 0x86 | 0x8c) || matches!(kind, 1 | 2)) {
            if self.frames.len() >= 100 {
                self.frames.pop_front();
            }
            self.frames.push_back(hex(bytes));
        }
        match bytes[0] {
            0x05 if self.awaiting_self => {
                self.awaiting_self = false;
                self.enqueue(vec![0x04], After::Nothing, None, None);
            }
            // Un anuncio nuevo: se guarda el contacto si es una sala, un repetidor o una BBS.
            0x8a if !self.syncing && n >= 132 && matches!(bytes[33], 1..=3) => {
                if bytes[33] != 1 || is_bbs(&contact_name(bytes)) {
                    let mut ask = vec![0x1e];
                    ask.extend_from_slice(&bytes[1..33]);
                    self.enqueue(ask, After::Nothing, None, None);
                }
            }
            0x03 if !self.awaiting_self && n >= 132 => {
                self.sync_alive = true;
                let key = hex(&bytes[1..7]);
                if matches!(bytes[33], 2 | 3) {
                    self.nodes.insert(key.clone(), format!("{}{}", bytes[33], hex(&bytes[1..33])));
                } else {
                    self.nodes.remove(&key);
                }
                let label = contact_name(bytes);
                let named = is_bbs(&label);
                let name = if label.is_empty() { key.clone() } else { label };
                self.contacts.insert(key, name);
                self.note_progress(named || !self.syncing);
            }
            0x04 if !self.awaiting_self => self.finish_sync(),
            // Un mensaje vacío no se entrega, pero detrás puede haber otros.
            0x07 | 0x10 => {
                let (key, start) = if bytes[0] == 0x07 { (1, 13) } else { (4, 16) };
                if kind == 0 && n > start {
                    self.deliver(&text(&bytes[start..]), &hex(&bytes[key..key + 6]));
                }
                self.sync_next();
            }
            0x83 | 0x08 | 0x11 => self.sync_next(),
            _ => {}
        }
    }

    // Consultas a la BBS, que atiende de una en una

    fn send_line(&mut self, asked: u64, request: &Value, now: u32) {
        let refuse = |me: &mut Self, why: &str| me.fail(asked, why);
        if self.syncing {
            return refuse(self, "Espera a que termine la sincronización de contactos y vuelve a intentar.");
        }
        let claim = &request["expectedContactPk"];
        if !claim.is_null() && claim.as_str() != Some(self.selected.as_str()) {
            return refuse(self, MOVED);
        }
        if self.selected.is_empty() {
            return refuse(self, "Elige primero el contacto del repetidor BBS.");
        }
        let id = &request["connectionId"];
        if !id.is_null() && id.as_u64() != self.attempt {
            return refuse(self, "La conexión Bluetooth cambió.");
        }
        let (Some(line), Some(seq)) = (request["line"].as_str(), request["seq"].as_i64()) else {
            return refuse(self, BAD_LINE);
        };
        if !line_is_valid(line, seq) {
            return refuse(self, BAD_LINE);
        }
        if seq <= 0 && claim.is_null() {
            return refuse(self, MOVED);
        }
        if self.waiting.iter().map(|w| &w.line).chain(&self.lines).any(|l| l.seq == seq) {
            return refuse(self, &format!("La secuencia BBS {seq} ya está en curso."));
        }
        if self.lines.len() >= QUEUE {
            return refuse(self, "Hay demasiadas consultas BBS en cola.");
        }
        let contact: Vec<u8> = (0..6).filter_map(|i| u8::from_str_radix(self.selected.get(i * 2..i * 2 + 2)?, 16).ok()).collect();
        let mut bytes = vec![0x02];
        if self.wire == Some(Wire::Modem) {
            let Ok(length) = u8::try_from(line.len()) else {
                return refuse(self, "La trama BBS es demasiado larga.");
            };
            bytes.extend(contact);
            bytes.push(length);
        } else {
            // Dos mensajes con la misma hora serían el mismo para la red.
            self.last_time = now.max(self.last_time.wrapping_add(1));
            bytes.extend([0, 0]);
            bytes.extend(self.last_time.to_le_bytes());
            bytes.extend(contact);
        }
        bytes.extend(line.as_bytes());
        let timeout = request["timeoutMs"].as_u64().unwrap_or(12_000).clamp(1, 60_000);
        let line = Line { token: self.token(), asked, seq, contact: self.selected.clone(), bytes, timeout };
        self.lines.push_back(line);
        self.pump_line();
    }

    fn pump_line(&mut self) {
        while self.waiting.is_none() {
            let Some(line) = self.lines.pop_front() else { return };
            let (token, bytes) = (line.token, line.bytes.clone());
            self.waiting = Some(Waiting {
                line, armed: false, round: 0, parts: BTreeMap::new(), count: 0,
                sends: 1, acks: Vec::new(), confirmed: false, done: false, fenced: false, awaiting_sent: false,
            });
            if self.writes.len() >= QUEUE {
                self.line_failed(token, FULL);
                continue;
            }
            self.push_line(token, bytes);
        }
    }

    fn push_line(&mut self, token: u64, bytes: Vec<u8>) {
        if self.wire == Some(Wire::Nus) {
            if let Some(waiting) = self.waiting.as_mut() {
                waiting.fenced = false;
                waiting.awaiting_sent = true;
            }
            self.writes.push_back(Write { bytes: vec![0x05], after: After::Nothing, asked: None, line: None });
        }
        self.writes.push_back(Write { bytes, after: After::Nothing, asked: None, line: Some(token) });
        self.pump();
    }

    /// La respuesta del Companion a la consulta: qué acuse esperar y cuánto.
    fn line_sent(&mut self, bytes: &[u8]) {
        let Some(waiting) = self.waiting.as_mut() else { return };
        waiting.awaiting_sent = false;
        let [0x06, _, a, b, c, d, e, f, g, h, ..] = *bytes else { return };
        waiting.acks.push([a, b, c, d]);
        if waiting.done {
            return;
        }
        let (token, last) = (waiting.line.token, waiting.sends >= MAX_SENDS);
        let wait = u64::from(u32::from_le_bytes([e, f, g, h])).clamp(RETRY_MIN_MS, RETRY_MAX_MS);
        // El último envío también espera todo lo estimado antes de darse por perdido.
        self.expect_reply(wait + RETRY_MARGIN_MS);
        if !last {
            self.after(wait, Due::Retry(token));
        }
    }

    /// Con la misma hora: la BBS confirma un reintento sin volver a ejecutarlo.
    fn resend(&mut self, token: u64) {
        let Some(waiting) = self.waiting.as_mut().filter(|w| w.line.token == token && !w.done) else { return };
        if waiting.line.contact != self.selected {
            return;
        }
        waiting.sends += 1;
        let mut bytes = waiting.line.bytes.clone();
        bytes[2] = waiting.sends - 1;
        self.push_line(token, bytes);
    }

    fn confirm(&mut self, ack: &[u8]) {
        let Some(waiting) = self.waiting.as_mut().filter(|w| !w.confirmed && w.acks.iter().any(|a| a[..] == *ack)) else {
            return;
        };
        waiting.confirmed = true;
        waiting.done = true;
        waiting.line.timeout = waiting.line.timeout.max(CONFIRMED_WAIT_MS);
        self.expect_reply(0);
    }

    fn line_failed(&mut self, token: u64, why: &str) {
        if self.waiting.as_ref().is_some_and(|w| w.line.token == token) {
            if let Some(failed) = self.waiting.take() {
                self.fail(failed.line.asked, why);
            }
            self.pump_line();
        }
    }

    /// Empieza la espera de la respuesta, o la empieza otra vez con cada parte que llega.
    fn expect_reply(&mut self, at_least: u64) {
        let round = self.token();
        if let Some(waiting) = self.waiting.as_mut() {
            waiting.round = round;
            let ms = waiting.line.timeout.max(at_least);
            self.after(ms, Due::Reply(round));
        }
    }

    fn deliver(&mut self, message: &str, sender: &str) {
        let Some(waiting) = self.waiting.as_mut() else { return };
        if !waiting.armed || waiting.line.contact != sender || self.selected != sender {
            return;
        }
        let seq = waiting.line.seq;
        let lines = if seq <= 0 {
            // Las respuestas de SysOp son texto suelto, sin número de secuencia.
            let reply = message.trim();
            let matches = match reply {
                "Encuesta u opcion invalida." | "Invalid poll or option." => seq == -1,
                "SysOp OK." | "Post failed (invalid board or full)." | "Error al publicar (tablero lleno o invalido)." => seq == 0,
                _ => SYSOP.contains(&reply),
            };
            if !matches {
                return;
            }
            waiting.done = true;
            vec![reply.to_string()]
        } else {
            let Some(at) = message.find("@B1:") else { return };
            let line = &message[at..];
            let fields: Vec<&str> = line.split(':').collect();
            if fields.len() < 4 || !matches!(fields[1], "OK" | "ERR" | "PART") || fields[2] != seq.to_string() {
                return;
            }
            waiting.done = true;
            if fields[1] == "PART" {
                // "@B1:PART:<seq>:<i>/<n>:<trozo>", en cualquier orden: la respuesta son todas.
                let place = fields[3].split_once('/').and_then(|(i, n)| Some((i.parse::<usize>().ok()?, n.parse::<usize>().ok()?)));
                let Some((index, count)) = place else { return };
                if !(1..=6).contains(&count) || !(1..=count).contains(&index) || (!waiting.parts.is_empty() && waiting.count != count) {
                    return;
                }
                waiting.count = count;
                if waiting.parts.contains_key(&index) {
                    return;
                }
                waiting.parts.insert(index, line.to_string());
                if waiting.parts.len() < count {
                    return self.expect_reply(0);
                }
                waiting.parts.values().cloned().collect()
            } else {
                vec![line.to_string()]
            }
        };
        let Some(done) = self.waiting.take() else { return };
        let mut answer = json!({ "ok": true, "line": lines[0] });
        if lines.len() > 1 {
            answer["lines"] = json!(lines);
        }
        self.out.push(Out::Reply(done.line.asked, answer));
        self.pump_line();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BBS: &str = "aabbccddeeff";

    /// El enlace con una radio de mentira que confirma cada escritura.
    #[derive(Default)]
    struct Rig {
        bridge: Bridge,
        asked: u64,
        answers: HashMap<u64, Result<Value, String>>,
        written: Vec<Vec<u8>>,
        timers: Vec<(u64, u64)>,
        dropped: usize,
    }

    impl Rig {
        fn settle(&mut self) {
            while !self.bridge.out.is_empty() {
                for out in std::mem::take(&mut self.bridge.out) {
                    match out {
                        Out::Reply(id, answer) => assert!(self.answers.insert(id, Ok(answer)).is_none(), "contesta una vez"),
                        Out::Fail(id, why) => assert!(self.answers.insert(id, Err(why)).is_none(), "contesta una vez"),
                        Out::Write(attempt, token, bytes) => {
                            self.written.push(bytes);
                            self.bridge.radio(attempt, Radio::Written(token, Ok(())));
                        }
                        Out::Timer(token, ms) => self.timers.push((token, ms)),
                        Out::Drop => self.dropped += 1,
                        Out::Changed(_) | Out::Scan(_) | Out::Connect(..) => {}
                    }
                }
            }
        }
        fn ask(&mut self, request: Value) -> u64 {
            self.asked += 1;
            self.bridge.handle(self.asked, &request, 1_000);
            self.settle();
            self.asked
        }
        fn hear(&mut self, event: Radio) {
            let attempt = self.bridge.attempts;
            self.bridge.radio(attempt, event);
            self.settle();
        }
        fn frame(&mut self, bytes: &[u8]) {
            self.hear(Radio::Frame(bytes.to_vec()));
        }
        /// Vence el último plazo de esa duración.
        fn expire(&mut self, ms: u64) {
            let at = self.timers.iter().rposition(|t| t.1 == ms).expect("un plazo");
            let (token, _) = self.timers.remove(at);
            self.bridge.timer(token);
            self.settle();
        }
        fn status(&mut self) -> Value {
            let id = self.ask(json!({ "op": "ble_status" }));
            self.answers[&id].clone().unwrap()
        }
        fn picked(wire: Wire) -> (Rig, u64) {
            let mut rig = Rig::default();
            let connect = rig.ask(json!({ "op": "ble_connect" }));
            rig.hear(Radio::Found { id: "x".into(), name: String::new() });
            rig.hear(Radio::Found { id: "x".into(), name: "MeshCore uno".into() });
            assert_eq!(rig.status()["devices"], json!([{ "id": "x", "name": "MeshCore uno" }]));
            rig.ask(json!({ "op": "ble_pick", "id": "x" }));
            rig.hear(Radio::Ready(wire));
            (rig, connect)
        }
        /// Un enlace por el Companion con una BBS y un repetidor, y la BBS elegida.
        fn linked() -> Rig {
            let (mut rig, connect) = Rig::picked(Wire::Nus);
            rig.frame(&[0x05, 1, 2, 3]);
            rig.frame(&contact(0x03, 0xaa, 1, "Mi ZBBS"));
            rig.frame(&contact(0x03, 0x11, 2, "Repetidor"));
            rig.frame(&[0x04, 0, 0, 0, 0]);
            assert_eq!(rig.answers[&connect].as_ref().unwrap()["connected"], true);
            rig.ask(json!({ "op": "ble_select_contact", "pkHex": BBS }));
            rig.written.clear();
            rig
        }
        fn line(&mut self, line: &str, seq: i64) -> u64 {
            self.ask(json!({ "op": "ble_send_and_wait", "line": line, "seq": seq, "timeoutMs": 5000, "expectedContactPk": BBS }))
        }
        fn message(&mut self, text: &str) {
            let mut frame = vec![0x07, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 0, 0, 0, 0, 0, 0];
            frame.extend(text.as_bytes());
            self.frame(&frame);
        }
    }

    fn contact(code: u8, first: u8, kind: u8, name: &str) -> Vec<u8> {
        let mut frame = vec![0u8; 148];
        frame[0] = code;
        frame[1..7].copy_from_slice(&[first, 0xbb, 0xcc, 0xdd, 0xee, 0xff]);
        frame[33] = kind;
        frame[100..100 + name.len()].copy_from_slice(name.as_bytes());
        frame
    }

    #[test]
    fn el_companion_se_conecta_y_ordena_los_contactos() {
        let mut rig = Rig::linked();
        let status = rig.status();
        assert_eq!(status["mode"], "ble-nus");
        assert_eq!(status["connectionId"], 1);
        assert_eq!(status["syncingContacts"], false);
        assert_eq!(status["selectedContactName"], "Mi ZBBS");
        assert_eq!(status["contacts"][0]["name"], "Mi ZBBS");
        let nodes = rig.ask(json!({ "op": "ble_radio", "connectionId": 1, "list": true }));
        assert_eq!(rig.answers[&nodes].as_ref().unwrap()["nodes"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn el_modem_de_la_bbs_tambien() {
        let (mut rig, connect) = Rig::picked(Wire::Modem);
        assert_eq!(rig.written, [vec![0x03], vec![0x01]]);
        let mut page = vec![0x81, 1, 1, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 1, 3];
        page.extend(b"BBS");
        rig.frame(&page);
        assert!(rig.answers[&connect].is_ok());
        rig.ask(json!({ "op": "ble_select_contact", "pkHex": BBS }));
        rig.written.clear();
        let asked = rig.line("@B1:HELLO:7", 7);
        assert_eq!(rig.written[0][..9], [0x02, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 11, b'@']);
        let mut reply = vec![0x83, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 0, 0, 0, 0, 0, 15];
        reply.extend(b"@B1:OK:7:1/1:ok");
        rig.frame(&reply);
        assert_eq!(rig.answers[&asked], Ok(json!({ "ok": true, "line": "@B1:OK:7:1/1:ok" })));
    }

    #[test]
    fn una_consulta_que_el_modem_rechaza_falla_al_momento() {
        let (mut rig, connect) = Rig::picked(Wire::Modem);
        let mut page = vec![0x81, 1, 1, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 1, 4];
        page.extend(b"ZBBS");
        rig.frame(&page);
        assert!(rig.answers[&connect].is_ok());
        rig.ask(json!({ "op": "ble_select_contact", "pkHex": BBS }));
        let asked = rig.line("@B1:HELLO:7", 7);
        rig.frame(&[0x82, 0]);
        assert!(!rig.answers.contains_key(&asked));
        rig.frame(&[0x82, 2]);
        assert_eq!(rig.answers[&asked], Err("El Companion no pudo enviar el mensaje por LoRa.".into()));
    }

    #[test]
    fn el_emparejamiento_tiene_tiempo_para_el_pin() {
        let (rig, _) = Rig::picked(Wire::Nus);
        assert!(rig.timers.iter().all(|t| t.1 != WRITE_MS));
    }

    #[test]
    fn una_consulta_espera_su_respuesta_y_la_siguiente_espera_a_la_primera() {
        let mut rig = Rig::linked();
        let one = rig.line("@B1:HELLO:1", 1);
        let two = rig.line("@B1:BOARDS:2", 2);
        assert_eq!(rig.written.len(), 2);
        assert_eq!(rig.written[0], [0x05]);
        assert_eq!(rig.written[1][..13], [0x02, 0, 0, 0xe8, 0x03, 0, 0, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]);
        rig.message("@B1:OK:9:1/1:otra");
        assert!(!rig.answers.contains_key(&one));
        rig.message("@B1:OK:1:1/1:a");
        assert_eq!(rig.answers[&one].as_ref().unwrap()["line"], "@B1:OK:1:1/1:a");
        // La hora cambia aunque el reloj no: dos mensajes iguales serían uno.
        assert!(rig.written.iter().any(|w| w.starts_with(&[0x02, 0, 0, 0xe9, 0x03])));
        rig.expire(5000);
        assert!(rig.answers[&two].as_ref().unwrap_err().contains("secuencia 2"));
        assert!(rig.status()["connected"] == true, "un plazo vencido no tira el enlace");
    }

    impl Rig {
        /// El Companion contesta a la hora pedida y a la consulta, con su acuse y lo que calcula que tardará.
        fn sent(&mut self, ack: u8, estimate: u32) {
            self.frame(&[0x09, 0, 0, 0, 0]);
            let mut frame = vec![0x06, 0, ack, 0, 0, 0];
            frame.extend(estimate.to_le_bytes());
            self.frame(&frame);
        }
        fn sends(&self) -> Vec<Vec<u8>> {
            self.written.iter().filter(|w| w[0] == 2).cloned().collect()
        }
        fn post(&mut self) -> u64 {
            self.ask(json!({ "op": "ble_send_and_wait", "line": "@B1:POST:5:1:hola", "seq": 5, "timeoutMs": 15_000 }))
        }
    }

    #[test]
    fn sin_acuse_se_repite_con_la_misma_hora_hasta_tres_envios() {
        let mut rig = Rig::linked();
        let asked = rig.post();
        rig.sent(1, 6_000);
        rig.expire(6_000);
        rig.sent(2, 100);
        rig.expire(4_000);
        rig.sent(3, 90_000);
        // El último envío no programa otro, pero sí espera todo lo estimado.
        assert!(rig.timers.iter().all(|t| t.1 != RETRY_MAX_MS));
        let sends = rig.sends();
        assert_eq!(sends.iter().map(|w| w[2]).collect::<Vec<_>>(), [0, 1, 2]);
        assert!(sends.iter().all(|w| w[3..] == sends[0][3..]));
        rig.expire(RETRY_MAX_MS + RETRY_MARGIN_MS);
        assert!(rig.answers[&asked].is_err());
    }

    #[test]
    fn una_retransmision_descartada_en_la_cola_no_se_queda_con_la_respuesta_siguiente() {
        let mut rig = Rig::linked();
        rig.post();
        rig.sent(1, 6_000);
        let (login, write) = unwritten(&mut rig, json!({ "op": "ble_radio", "connectionId": 1, "frame": [26, 1] }));
        // La retransmisión espera detrás de esa escritura y allí se confirma la entrega.
        rig.expire(6_000);
        rig.frame(&[0x82, 1, 0, 0, 0, 1, 0, 0, 0]);
        rig.hear(Radio::Written(write, Ok(())));
        assert!(rig.answers[&login].is_ok());
        rig.sent(7, 4_000);
        assert_eq!(rig.sends().len(), 1);
        let read = rig.ask(json!({ "op": "ble_radio", "connectionId": 1 }));
        let frames = rig.answers[&read].as_ref().unwrap()["frames"].as_array().unwrap().clone();
        assert!(frames.iter().any(|f| f.as_str().unwrap().starts_with("0600")), "{frames:?}");
    }

    #[test]
    fn el_acuse_de_cualquier_intento_para_los_reintentos_y_alarga_la_espera() {
        let mut rig = Rig::linked();
        let asked = rig.post();
        rig.sent(1, 6_000);
        rig.expire(6_000);
        rig.sent(2, 6_000);
        let armed = rig.timers.len();
        rig.frame(&[0x82, 9, 0, 0, 0, 1, 0, 0, 0]);
        assert_eq!(rig.timers.len(), armed, "un acuse ajeno no cambia la espera");
        rig.frame(&[0x82, 1, 0, 0, 0, 1, 0, 0, 0]);
        rig.expire(6_000);
        assert_eq!(rig.sends().len(), 2);
        rig.expire(CONFIRMED_WAIT_MS);
        assert!(rig.answers[&asked].is_err());
    }

    #[test]
    fn una_respuesta_un_rechazo_o_cambiar_de_bbs_dejan_un_solo_envio() {
        for how in ["respuesta", "parte", "rechazo", "contacto"] {
            let mut rig = Rig::linked();
            rig.post();
            // Lo que contesta a una escritura anterior llega antes que la hora y no es de la consulta.
            rig.frame(&[0x06, 0, 9, 0, 0, 0, 0xa0, 0x0f, 0, 0]);
            assert!(rig.timers.iter().all(|t| t.1 != 4_000));
            if how == "rechazo" {
                rig.frame(&[0x09, 0, 0, 0, 0]);
                rig.frame(&[0x01, 2]);
                assert!(rig.timers.iter().all(|t| t.1 != 6_000));
            } else {
                rig.sent(1, 6_000);
                match how {
                    "respuesta" => rig.message("@B1:OK:5:1/1:seq=7"),
                    "parte" => rig.message("@B1:PART:5:1/2:se"),
                    _ => {
                        rig.ask(json!({ "op": "ble_select_contact", "pkHex": "11bbccddeeff" }));
                    }
                }
                rig.expire(6_000);
            }
            assert_eq!(rig.sends().len(), 1, "{how}");
        }
    }

    #[test]
    fn por_el_modem_no_se_repite_nada() {
        let (mut rig, _) = Rig::picked(Wire::Modem);
        let mut page = vec![0x81, 1, 1, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 1, 4];
        page.extend(b"ZBBS");
        rig.frame(&page);
        rig.ask(json!({ "op": "ble_select_contact", "pkHex": BBS }));
        rig.written.clear();
        rig.post();
        rig.frame(&[0x82, 0]);
        assert_eq!(rig.written.len(), 1);
        rig.expire(15_000);
        assert_eq!(rig.written.len(), 1);
    }

    #[test]
    fn una_respuesta_larga_llega_entera_y_en_orden() {
        let mut rig = Rig::linked();
        let asked = rig.line("@B1:READ:3", 3);
        rig.message("@B1:PART:3:2/2:b");
        rig.message("@B1:PART:3:2/2:b");
        assert!(!rig.answers.contains_key(&asked));
        rig.message("@B1:PART:3:1/2:a");
        assert_eq!(rig.answers[&asked].as_ref().unwrap()["lines"], json!(["@B1:PART:3:1/2:a", "@B1:PART:3:2/2:b"]));
    }

    #[test]
    fn el_sysop_contesta_con_texto_suelto() {
        let mut rig = Rig::linked();
        let bad = rig.line("/sys del 01 5", 0);
        assert_eq!(rig.answers[&bad], Err(BAD_LINE.into()));
        let asked = rig.line("/sys del 1 5", 0);
        rig.message("hola");
        assert!(!rig.answers.contains_key(&asked));
        rig.message("SysOp OK.");
        assert_eq!(rig.answers[&asked].as_ref().unwrap()["line"], "SysOp OK.");
        let poll = rig.line("/sys poll", -1);
        rig.message("SysOp OK.");
        assert!(!rig.answers.contains_key(&poll));
        rig.message("Invalid poll or option.");
        assert!(rig.answers[&poll].is_ok());
    }

    #[test]
    fn cambiar_de_bbs_no_envia_lo_pendiente_a_la_nueva() {
        let mut rig = Rig::linked();
        rig.line("@B1:A:1", 1);
        let queued = rig.line("@B1:B:2", 2);
        rig.ask(json!({ "op": "ble_select_contact", "pkHex": "11bbccddeeff" }));
        rig.expire(5000);
        assert_eq!(rig.answers[&queued], Err(MOVED.into()));
        assert_eq!(rig.written.iter().filter(|w| w[0] == 2).count(), 1);
    }

    #[test]
    fn al_caer_el_enlace_falla_todo_una_vez() {
        let mut rig = Rig::linked();
        let one = rig.line("@B1:A:1", 1);
        let two = rig.line("@B1:B:2", 2);
        rig.hear(Radio::Lost("adiós".into()));
        assert_eq!(rig.answers[&one], Err("adiós".into()));
        assert_eq!(rig.answers[&two], Err("adiós".into()));
        assert_eq!(rig.status()["connected"], false);
        rig.message("@B1:OK:1:1/1:tarde");
        // El siguiente intento lleva otro número, y lo que diga el anterior no cuenta.
        let again = rig.ask(json!({ "op": "ble_connect" }));
        rig.bridge.radio(1, Radio::Lost("viejo".into()));
        rig.settle();
        assert!(!rig.answers.contains_key(&again));
        rig.ask(json!({ "op": "ble_pick_cancel" }));
        assert!(rig.answers[&again].is_err());
        assert_eq!(rig.status()["picking"], false);
    }

    #[test]
    fn una_lista_larga_no_corta_el_enlace_mientras_llegan_contactos() {
        let (mut rig, _) = Rig::picked(Wire::Nus);
        rig.frame(&[0x05, 1, 2, 3]);
        for first in 0..3 {
            rig.frame(&contact(0x03, first, 1, "Vecino"));
            rig.expire(30_000);
            assert_eq!(rig.status()["connected"], true);
        }
        rig.expire(30_000);
        assert_eq!(rig.status()["connected"], false, "sin contactos nuevos, el plazo vence");
    }

    #[test]
    fn actualizar_los_contactos_no_saca_de_la_sala() {
        let mut rig = Rig::linked();
        rig.ask(json!({ "op": "ble_radio", "connectionId": 1, "frame": [26, 1, 2] }));
        let mut message = vec![0x07, 0x11, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 0, 2, 0, 0, 0, 0, 9, 9, 9, 9];
        message.extend(b"hola");
        rig.frame(&message);
        rig.ask(json!({ "op": "ble_refresh_contacts" }));
        rig.frame(&message);
        rig.frame(&[0x04, 0, 0, 0, 0]);
        rig.frame(&message);
        let read = rig.ask(json!({ "op": "ble_radio", "connectionId": 1 }));
        assert_eq!(rig.answers[&read].as_ref().unwrap()["frames"].as_array().unwrap().len(), 3);
    }

    /// Hace la petición sin que la radio confirme la escritura, y devuelve cuál es.
    fn unwritten(rig: &mut Rig, request: Value) -> (u64, u64) {
        rig.asked += 1;
        rig.bridge.handle(rig.asked, &request, 1_000);
        let mut write = None;
        for out in std::mem::take(&mut rig.bridge.out) {
            match out {
                Out::Write(_, token, _) => write = Some(token),
                Out::Timer(token, ms) => rig.timers.push((token, ms)),
                _ => {}
            }
        }
        (rig.asked, write.expect("una escritura"))
    }

    #[test]
    fn si_falla_la_peticion_de_contactos_el_enlace_cae_y_lo_dice() {
        let mut rig = Rig::linked();
        let (asked, write) = unwritten(&mut rig, json!({ "op": "ble_refresh_contacts" }));
        rig.hear(Radio::Written(write, Err("no salió".into())));
        assert_eq!(rig.answers[&asked], Err("no salió".into()));
        assert_eq!(rig.status()["syncingContacts"], false);
        assert_eq!(rig.status()["connected"], false);
    }

    #[test]
    fn con_la_cola_llena_no_se_empieza_a_actualizar_los_contactos() {
        let mut rig = Rig::linked();
        for _ in 0..=QUEUE {
            rig.bridge.handle(0, &json!({ "op": "ble_send_advert" }), 1_000);
        }
        rig.bridge.out.clear();
        rig.bridge.handle(900, &json!({ "op": "ble_refresh_contacts" }), 1_000);
        assert!(rig.bridge.out.contains(&Out::Fail(900, FULL.into())));
        assert!(!rig.bridge.syncing && !rig.bridge.contacts.is_empty());
    }

    #[test]
    fn una_escritura_que_no_acaba_tira_el_enlace() {
        let mut rig = Rig::linked();
        let line = json!({ "op": "ble_send_and_wait", "line": "@B1:A:1", "seq": 1, "timeoutMs": 60_000 });
        let (asked, _) = unwritten(&mut rig, line);
        rig.expire(8_000);
        assert_eq!(rig.answers[&asked], Err("La escritura Bluetooth no terminó a tiempo.".into()));
        assert_eq!(rig.status()["connected"], false);
        // Una escritura confirmada no deja un plazo que corte el enlace después.
        let mut rig = Rig::linked();
        rig.line("@B1:A:1", 1);
        rig.expire(8_000);
        assert_eq!(rig.status()["connected"], true);
    }

    #[test]
    fn un_mensaje_vacio_no_para_la_descarga_de_los_siguientes() {
        for (code, length) in [(0x07, 13), (0x10, 16)] {
            let mut rig = Rig::linked();
            let mut empty = vec![0; length];
            empty[0] = code;
            rig.frame(&empty);
            assert_eq!(rig.written, [vec![0x0a]]);
        }
    }

    #[test]
    fn nada_se_elige_solo() {
        let mut rig = Rig::default();
        let connect = rig.ask(json!({ "op": "ble_connect" }));
        rig.hear(Radio::Found { id: "x".into(), name: "MeshCore uno".into() });
        assert!(rig.written.is_empty() && !rig.answers.contains_key(&connect));
        let other = rig.ask(json!({ "op": "ble_pick", "id": "y" }));
        assert!(rig.answers[&other].is_err());
        rig.expire(90_000);
        assert!(rig.answers[&connect].is_err());
        assert_eq!(rig.dropped, 1);
    }

    #[test]
    fn solo_los_nombres_con_zbbs_son_bbs() {
        for name in ["ZBBS", "Mi ZBBS", "V43-Repeater ZBBS [RO]", "zbbs norte", "Casa ZBBS (MT)"] {
            assert!(is_bbs(name), "{name}");
        }
        for name in ["BBS", "Casa BBS", "V43-Repeater-BBS (x)", "Casa BBS (MT)", "bb"] {
            assert!(!is_bbs(name), "{name}");
        }
    }
}
