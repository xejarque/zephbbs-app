//! La radio de verdad, con btleplug: BlueZ en Linux y WinRT en Windows (y CoreBluetooth al probar en un Mac).

use crate::bridge::{Radio, Wire};
use btleplug::api::{Central, CentralEvent, CentralState, CharPropFlags, Characteristic, Manager as _, Peripheral as _, ScanFilter, WriteType};
use btleplug::platform::{Adapter, Manager, Peripheral};
use futures::StreamExt;
use std::time::Duration;
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};
use tokio::task::JoinHandle;
use uuid::Uuid;

/// Servicio, característica de escritura y de avisos: primero el módem de la BBS, después el Companion de MeshCore.
const PROFILES: [(Wire, [u128; 3]); 2] = [
    (Wire::Modem, [0x7a657068_6262_5300_8000_00805f9b34fb, 0x7a657068_6262_5301_8000_00805f9b34fb, 0x7a657068_6262_5302_8000_00805f9b34fb]),
    (Wire::Nus, [0x6e400001_b5a3_f393_e0a9_e50e24dcca9e, 0x6e400002_b5a3_f393_e0a9_e50e24dcca9e, 0x6e400003_b5a3_f393_e0a9_e50e24dcca9e]),
];
/// Hay equipos que anuncian el nombre y no el servicio.
const NAMES: [&str; 3] = ["MeshCore", "ZephCore", "Zephta"];

const OFF: &str = "Bluetooth no está disponible. Comprueba que el ordenador tiene Bluetooth y que está encendido.";
const LOST: &str = "Se perdió la conexión Bluetooth con el Companion.";
const PAIR: &str = "El Companion no dejó abrir la conexión. Emparéjalo antes en los ajustes de Bluetooth del sistema con su PIN y vuelve a intentarlo.";

pub type Events = UnboundedSender<(u64, Radio)>;

pub struct Host {
    events: Events,
    /// Lo que hay en marcha para el intento actual: buscar, o el equipo conectado.
    task: Option<JoinHandle<()>>,
    writes: Option<UnboundedSender<(u64, Vec<u8>)>>,
    /// Suelta el equipo anterior antes de abrir otro.
    closing: Option<JoinHandle<()>>,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
}

impl Host {
    pub fn new(events: Events) -> Self {
        Host { events, task: None, writes: None, closing: None, stop: None }
    }

    pub fn scan(&mut self, attempt: u64) {
        let events = self.events.clone();
        self.start(attempt, move |stop| async move { scan(attempt, &events, stop).await });
    }

    pub fn connect(&mut self, attempt: u64, id: String) {
        self.close();
        let events = self.events.clone();
        let (writes, queued) = unbounded_channel();
        self.writes = Some(writes);
        self.start(attempt, move |stop| async move { link(attempt, &id, &events, queued, stop).await });
    }

    pub fn write(&mut self, attempt: u64, token: u64, bytes: Vec<u8>) {
        if self.writes.as_ref().is_none_or(|w| w.send((token, bytes)).is_err()) {
            let _ = self.events.send((attempt, Radio::Lost(LOST.into())));
        }
    }

    /// Para lo que haya en marcha; cada tarea deja la radio recogida antes de acabar.
    pub fn close(&mut self) {
        self.writes = None;
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        if let Some(task) = self.task.take() {
            self.closing = Some(task);
        }
    }

    pub async fn finish(&mut self) {
        self.close();
        if let Some(closing) = self.closing.take() {
            let _ = tokio::time::timeout(Duration::from_secs(3), closing).await;
        }
    }

    fn start<F>(&mut self, attempt: u64, work: impl FnOnce(tokio::sync::oneshot::Receiver<()>) -> F + Send + 'static)
    where
        F: std::future::Future<Output = Result<(), String>> + Send + 'static,
    {
        let (stop, stopped) = tokio::sync::oneshot::channel();
        self.stop = Some(stop);
        let (events, closing) = (self.events.clone(), self.closing.take());
        self.task = Some(tokio::spawn(async move {
            if let Some(closing) = closing {
                let _ = tokio::time::timeout(Duration::from_secs(5), closing).await;
            }
            if let Err(why) = work(stopped).await {
                let _ = events.send((attempt, Radio::Lost(why)));
            }
        }));
    }
}

async fn adapter() -> Result<Adapter, String> {
    let off = |e: btleplug::Error| {
        eprintln!("zbbs-ble: {e}");
        OFF.to_string()
    };
    let manager = Manager::new().await.map_err(off)?;
    let adapter = manager.adapters().await.map_err(off)?.into_iter().next().ok_or(OFF)?;
    // CoreBluetooth tarda un momento en decir que está encendido.
    for _ in 0..20 {
        match adapter.adapter_state().await.map_err(off)? {
            CentralState::PoweredOn => return Ok(adapter),
            CentralState::PoweredOff => return Err(OFF.into()),
            CentralState::Unknown => tokio::time::sleep(Duration::from_millis(100)).await,
        }
    }
    Err(OFF.into())
}

/// El nombre de un equipo que puede ser un Companion y está cerca ahora mismo.
async fn companion(peripheral: &Peripheral) -> Option<String> {
    let seen = peripheral.properties().await.ok()??;
    // BlueZ recuerda equipos que ya no están: sin señal no se ofrecen, salvo que sigan conectados.
    if seen.rssi.is_none() && !peripheral.is_connected().await.unwrap_or(false) {
        return None;
    }
    let name = seen.local_name.or(seen.advertisement_name).unwrap_or_default();
    let service = PROFILES.iter().any(|(_, ids)| seen.services.contains(&Uuid::from_u128(ids[0])));
    (service || NAMES.iter().any(|prefix| name.starts_with(prefix))).then_some(name)
}

async fn scan(attempt: u64, events: &Events, mut stop: tokio::sync::oneshot::Receiver<()>) -> Result<(), String> {
    let adapter = tokio::select! { a = adapter() => a?, _ = &mut stop => return Ok(()) };
    let mut heard = adapter.events().await.map_err(|_| OFF)?;
    adapter.start_scan(ScanFilter::default()).await.map_err(|e| {
        eprintln!("zbbs-ble: {e}");
        OFF
    })?;
    let mut again = tokio::time::interval(Duration::from_secs(1));
    let result = loop {
        tokio::select! {
            _ = &mut stop => break Ok(()),
            event = heard.next() => match event {
                None | Some(CentralEvent::StateUpdate(CentralState::PoweredOff)) => break Err(OFF.to_string()),
                _ => {}
            },
            _ = again.tick() => for peripheral in adapter.peripherals().await.unwrap_or_default() {
                if let Some(name) = companion(&peripheral).await {
                    let _ = events.send((attempt, Radio::Found { id: peripheral.id().to_string(), name }));
                }
            },
        }
    };
    let _ = adapter.stop_scan().await;
    result
}

async fn link(
    attempt: u64,
    id: &str,
    events: &Events,
    writes: UnboundedReceiver<(u64, Vec<u8>)>,
    mut stop: tokio::sync::oneshot::Receiver<()>,
) -> Result<(), String> {
    const GONE: &str = "La selección Bluetooth ya no está disponible.";
    let adapter = tokio::select! { a = adapter() => a?, _ = &mut stop => return Ok(()) };
    let mut found = None;
    // Con un adaptador recién abierto hay que volver a oír el equipo.
    let mut scanning = false;
    for _ in 0..40 {
        found = (adapter.peripherals().await.map_err(|_| GONE)?).into_iter().find(|p| p.id().to_string() == id);
        if found.is_some() {
            break;
        }
        if !scanning {
            scanning = true;
            adapter.start_scan(ScanFilter::default()).await.map_err(|_| OFF)?;
        }
        tokio::select! { _ = tokio::time::sleep(Duration::from_millis(250)) => {}, _ = &mut stop => break }
    }
    if scanning {
        let _ = adapter.stop_scan().await;
    }
    let peripheral = found.ok_or(GONE)?;
    let result = tokio::select! {
        r = talk(attempt, &adapter, &peripheral, events, writes) => r,
        _ = &mut stop => Ok(()),
    };
    let _ = tokio::time::timeout(Duration::from_secs(3), peripheral.disconnect()).await;
    result
}

async fn talk(
    attempt: u64,
    adapter: &Adapter,
    peripheral: &Peripheral,
    events: &Events,
    mut writes: UnboundedReceiver<(u64, Vec<u8>)>,
) -> Result<(), String> {
    let say = |event| {
        let _ = events.send((attempt, event));
    };
    let refused = |why: &'static str| {
        move |e: btleplug::Error| {
            eprintln!("zbbs-ble: {e}");
            why.to_string()
        }
    };
    let mut heard = adapter.events().await.map_err(refused(LOST))?;
    if !peripheral.is_connected().await.unwrap_or(false) {
        // El primer intento falla a menudo si el equipo acaba de anunciarse.
        if peripheral.connect().await.is_err() {
            tokio::time::sleep(Duration::from_millis(500)).await;
            peripheral.connect().await.map_err(refused("No se pudo conectar con el Companion. Acércate y comprueba que no esté conectado a otro equipo."))?;
        }
    }
    peripheral.discover_services().await.map_err(refused(PAIR))?;
    let known = peripheral.characteristics();
    let has = |id: u128, flags: CharPropFlags| known.iter().find(|c| c.uuid == Uuid::from_u128(id) && c.properties.intersects(flags)).cloned();
    let mut frames = peripheral.notifications().await.map_err(refused(LOST))?;
    let mut open: Option<(Wire, Characteristic, Characteristic)> = None;
    let mut why = "No se encontró un servicio Bluetooth compatible.".to_string();
    for (wire, [_, input, output]) in PROFILES {
        let (Some(rx), Some(tx)) = (has(input, CharPropFlags::WRITE), has(output, CharPropFlags::NOTIFY | CharPropFlags::INDICATE)) else { continue };
        match peripheral.subscribe(&tx).await {
            Ok(()) => {
                open = Some((wire, rx, tx));
                break;
            }
            Err(e) => why = refused(PAIR)(e),
        }
    }
    let (wire, rx, tx) = open.ok_or(why)?;
    say(Radio::Ready(wire));
    let mut check = tokio::time::interval(Duration::from_secs(5));
    loop {
        tokio::select! {
            frame = frames.next() => match frame {
                Some(frame) if frame.uuid == tx.uuid => say(Radio::Frame(frame.value)),
                Some(_) => {}
                None => return Err(LOST.into()),
            },
            write = writes.recv() => {
                let Some((token, bytes)) = write else { return Ok(()) };
                // Lo que llegue mientras tanto espera en su cola: no se pierde ni cambia de orden.
                let sent = peripheral.write(&rx, &bytes, WriteType::WithResponse).await;
                say(Radio::Written(token, sent.map_err(refused("No se pudo enviar al Companion por Bluetooth."))));
            }
            event = heard.next() => match event {
                Some(CentralEvent::DeviceDisconnected(gone)) if gone == peripheral.id() => return Err(LOST.into()),
                Some(CentralEvent::StateUpdate(CentralState::PoweredOff)) => return Err(OFF.into()),
                _ => {}
            },
            _ = check.tick() => if !peripheral.is_connected().await.unwrap_or(true) {
                return Err(LOST.into());
            },
        }
    }
}
