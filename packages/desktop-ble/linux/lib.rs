//! El puente de `app.ts` con `zbbs-ble` (`apps/ble-helper`) en Linux y Windows. Un paquete de Exact solo puede usar
//! `exact_painted` y `std`, así que el Bluetooth vive en ese programa, que va junto al ejecutable de la app.
//!
//! Se abre con la primera petición, se le habla por su entrada y su salida (una línea JSON cada vez) y acaba al
//! cerrarle la entrada. Si no está o se cierra, la app sigue con la demo y la petición siguiente lo abre otra vez.

use exact_painted::package::{json, Context, Json, Notifier, Package, Reply};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};

type Pending = Arc<Mutex<BTreeMap<u64, Reply>>>;

const GONE: &str = "El programa de Bluetooth de ZephBBS se cerró. Vuelve a conectar.";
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
        let pending = std::mem::take(&mut *lock(&self.pending));
        for (_, reply) in pending {
            answer(reply, Err(GONE));
        }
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
    let pending = Pending::default();
    let waiting = pending.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(output).lines() {
            let Ok(line) = line else { break };
            let Ok(message) = line.parse::<Json>() else { continue };
            match message["changed"].as_str() {
                Some("ble") => notifier.changed("desktop-ble.bleStatus"),
                Some(_) => notifier.changed("desktop-ble.bleReady"),
                None => {
                    let asked = message["id"].as_u64().and_then(|id| lock(&waiting).remove(&id));
                    if let Some(reply) = asked {
                        answer(reply, message["error"].as_str().map_or(Ok(&message["answer"]), Err));
                    }
                }
            }
        }
        let left = std::mem::take(&mut *lock(&waiting));
        for (_, reply) in left {
            answer(reply, Err(GONE));
        }
        notifier.changed("desktop-ble.bleStatus");
        notifier.changed("desktop-ble.bleReady");
    });
    Some(Helper { child, input, pending })
}

impl DesktopBle {
    fn ask(&mut self, request: &Json, reply: Reply) {
        if self.helper.as_mut().is_some_and(|h| !matches!(h.child.try_wait(), Ok(None))) {
            self.helper = None;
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
        lock(&helper.pending).insert(id, reply);
        let line = json!({ "id": id, "request": request });
        let sent = helper.input.as_mut().is_some_and(|input| writeln!(input, "{line}").and_then(|()| input.flush()).is_ok());
        if !sent {
            if let Some(reply) = lock(&helper.pending).remove(&id) {
                answer(reply, Err(GONE));
            }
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
