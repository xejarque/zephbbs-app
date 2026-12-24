//! El Bluetooth de las apps de escritorio de Linux y Windows. La app lo abre (`packages/desktop-ble`) y le habla
//! por la entrada estándar, una petición JSON por línea: `{"id": 1, "request": {"op": "ble_status"}}`. Contesta con
//! `{"id": 1, "answer": …}` o `{"id": 1, "error": "…"}` y avisa de los cambios con `{"changed": "ble"}`. Al cerrarse la
//! entrada suelta el Companion y termina.

mod bridge;
mod radio;

use bridge::{Bridge, Out};
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::mpsc::unbounded_channel;

fn say(line: Value) {
    let mut out = std::io::stdout().lock();
    // Si la app ya no escucha, la entrada también se cierra y el programa acaba.
    let _ = writeln!(out, "{line}").and_then(|()| out.flush());
}

#[tokio::main]
async fn main() {
    let (asks, mut asked) = unbounded_channel::<String>();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if asks.send(line).is_err() {
                break;
            }
        }
    });
    let (events, mut heard) = unbounded_channel();
    let (rings, mut rang) = unbounded_channel::<u64>();
    let mut host = radio::Host::new(events);
    let mut bridge = Bridge::default();
    loop {
        tokio::select! {
            line = asked.recv() => {
                let Some(line) = line else { break };
                let Ok(ask) = serde_json::from_str::<Value>(&line) else { continue };
                let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs() as u32);
                bridge.handle(ask["id"].as_u64().unwrap_or(0), &ask["request"], now);
            }
            Some((attempt, event)) = heard.recv() => bridge.radio(attempt, event),
            Some(token) = rang.recv() => bridge.timer(token),
        }
        for out in std::mem::take(&mut bridge.out) {
            match out {
                Out::Reply(id, answer) => say(json!({ "id": id, "answer": answer })),
                Out::Fail(id, why) => say(json!({ "id": id, "error": why })),
                Out::Changed(topic) => say(json!({ "changed": topic })),
                Out::Scan(attempt) => host.scan(attempt),
                Out::Connect(attempt, id) => host.connect(attempt, id),
                Out::Drop => host.close(),
                Out::Write(attempt, token, bytes) => host.write(attempt, token, bytes),
                Out::Timer(token, ms) => {
                    let rings = rings.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(ms)).await;
                        let _ = rings.send(token);
                    });
                }
            }
        }
    }
    host.finish().await;
}
