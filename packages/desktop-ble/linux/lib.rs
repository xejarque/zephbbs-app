//! El puente de `app.ts` con `zbbs-ble` (`apps/ble-helper`) en Linux y Windows. Un paquete de Exact solo puede usar
//! `exact_painted` y `std`, así que el Bluetooth vive en ese programa, que va junto al ejecutable de la app.
//!
//! Se abre al pedirle algo que no sea el estado, se le habla por su entrada y su salida (una línea JSON cada vez) y
//! acaba al cerrarle la entrada. Si no está o se cierra, la app sigue con la demo y volver a conectar lo abre otra vez.

use exact_painted::package::{json, Context, Json, Notifier, Package, Reply};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};

/// Las respuestas que faltan; `None` cuando el programa ya no va a contestar más.
type Pending = Arc<Mutex<Option<BTreeMap<u64, Reply>>>>;

const GONE: &str = "El programa de Bluetooth de ZephBBS se cerró. Vuelve a conectar.";
const BROKEN: &str = "El programa de Bluetooth de ZephBBS no arranca. En Linux necesita BlueZ y libdbus.";
const MISSING: &str = "Falta el programa de Bluetooth de ZephBBS. Descomprime la descarga entera y abre la app desde su carpeta.";

struct Helper {
    child: Child,
    input: Option<ChildStdin>,
    pending: Pending,
}

impl Drop for Helper {
    fn drop(&mut self) {
        // Con la entrada cerrada suelta el Companion y acaba solo.
        self.input = None;
        finish(&self.pending, GONE);
        for _ in 0..20 {
            if !matches!(self.child.try_wait(), Ok(None)) {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub struct DesktopBle {
    context: Context,
    helper: Option<Helper>,
    next: u64,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn answer(reply: Reply, result: Result<&Json, &str>) {
    reply.send(match result {
        Ok(value) => json!({ "text": value.to_string(), "error": "" }),
        Err(why) => json!({ "text": "", "error": why }),
    });
}

/// No habrá más respuestas: falla las que faltan.
fn finish(pending: &Pending, why: &str) {
    let left = lock(pending).take();
    for (_, reply) in left.into_iter().flatten() {
        answer(reply, Err(why));
    }
}

/// Junto a la app, o donde diga `ZBBS_BLE_HELPER` al desarrollar.
fn program() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("ZBBS_BLE_HELPER") {
        return Some(path.into());
    }
    let name = if cfg!(windows) { "zbbs-ble.exe" } else { "zbbs-ble" };
    let path = std::env::current_exe().ok()?.parent()?.join(name);
    path.is_file().then_some(path)
}

fn open(notifier: Notifier) -> Option<Helper> {
    let mut command = Command::new(program()?);
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command.spawn().ok()?;
    let input = child.stdin.take();
    let output = child.stdout.take()?;
    let pending: Pending = Arc::new(Mutex::new(Some(BTreeMap::new())));
    let waiting = pending.clone();
    std::thread::spawn(move || {
        let mut spoke = false;
        for line in BufReader::new(output).lines() {
            let Ok(line) = line else { break };
            let Ok(message) = line.parse::<Json>() else { continue };
            spoke = true;
            match message["changed"].as_str() {
                Some("ble") => notifier.changed("desktop-ble.bleStatus"),
                Some(_) => notifier.changed("desktop-ble.bleReady"),
                None => {
                    let asked = message["id"].as_u64().and_then(|id| lock(&waiting).as_mut()?.remove(&id));
                    if let Some(reply) = asked {
                        answer(reply, message["error"].as_str().map_or(Ok(&message["answer"]), Err));
                    }
                }
            }
        }
        finish(&waiting, if spoke { GONE } else { BROKEN });
        notifier.changed("desktop-ble.bleStatus");
        notifier.changed("desktop-ble.bleReady");
    });
    Some(Helper { child, input, pending })
}

impl DesktopBle {
    fn ask(&mut self, request: &Json, reply: Reply) {
        if self.helper.as_ref().is_some_and(|h| lock(&h.pending).is_none()) {
            self.helper = None;
        }
        // Leer el estado no abre el programa: su cierre hace releerlo, y uno que no arranca se abriría sin parar.
        if self.helper.is_none() && request["op"] == "ble_status" && program().is_some() {
            return answer(reply, Ok(&json!({ "supported": true, "multipart": true, "connected": false })));
        }
        if self.helper.is_none() {
            self.helper = open(self.context.notifier());
        }
        let Some(helper) = self.helper.as_mut() else {
            // Sin el programa no hay Bluetooth que ofrecer: el estado lo dice y lo demás falla con el motivo.
            return if request["op"] == "ble_status" {
                answer(reply, Ok(&json!({ "supported": false })))
            } else {
                answer(reply, Err(MISSING))
            };
        };
        self.next += 1;
        let id = self.next;
        match lock(&helper.pending).as_mut() {
            Some(pending) => pending.insert(id, reply),
            None => return answer(reply, Err(GONE)),
        };
        let line = json!({ "id": id, "request": request });
        if let Some(input) = helper.input.as_mut() {
            // Si ya no escucha, se está cerrando: quien lee su salida contesta con el motivo.
            let _ = writeln!(input, "{line}").and_then(|()| input.flush());
        }
    }
}

impl Package for DesktopBle {
    fn new(context: Context) -> Self {
        DesktopBle { context, helper: None, next: 0 }
    }

    fn later(&mut self, name: &str, args: &Json, _preferred: Option<&Json>, reply: Reply) {
        match name {
            "bleStatus" | "bleReady" => self.ask(&json!({ "op": "ble_status" }), reply),
            "bleRequest" => match args["request"].as_str().and_then(|r| r.parse::<Json>().ok()) {
                Some(request) => self.ask(&request, reply),
                None => reply.error("TypeError", None),
            },
            _ => reply.error("NotSupportedError", None),
        }
    }

    fn destroy(&mut self) {
        self.helper = None;
    }
}
