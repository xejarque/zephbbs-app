import CoreBluetooth
import Foundation
#if os(iOS) && canImport(UIKit)
import UIKit
#endif

// ZephBBS's one native module: the Bluetooth bridge behind `native.later`
// (`app.ts` → `bbs-core/native-ble-transport.ts`). It answers the same
// operations and snapshot fields as `modules/web/index.js`, so the app sees
// one contract on every host.
//
// CoreBluetooth and every piece of bridge state live on the main queue, and
// each request is answered exactly once — `send` or `fail`, never both and
// never twice. (`ExactReply` also ignores a second answer, so the invariant
// holds on both sides.) A link loss tears the session down once: the pending
// connect, the B1 request in flight, the requests queued behind it and every
// queued write are all failed there, and the peripheral is cancelled before
// it can be picked up again.
//
// Choosing a Companion is always explicit: a Spanish picker with Cancel, one
// row per advertising device, and never an automatic connection to the first
// one seen. Cancelling, Bluetooth switching off, backgrounding the app or a
// stale picker callback all end the attempt instead of connecting.
//
// Every `context.changed` key is one `app.ts` watches: `ble` for the status
// snapshot and `ble-ready` for link readiness.
final class Module: ExactModule {
    private var link: ZephBLELink?
    private var closed = false

    /// Created on the main queue, so CoreBluetooth's own queue is the main one.
    private func bridge() -> ZephBLELink {
        if let link { return link }
        let created = ZephBLELink { [weak self] key in self?.context.changed(key) }
        link = created
        return created
    }

    override func later(_ request: [String: Any], reply: ExactReply) {
        DispatchQueue.main.async {
            guard !self.closed else { reply.fail("La sesión nativa terminó."); return }
            self.bridge().handle(request, send: { reply.send($0) }, fail: { reply.fail($0) })
        }
    }

    /// The session is ending: end the link and fail whatever it still owes,
    /// once, rather than leaving a CoreBluetooth connection behind it.
    override func destroy() {
        closed = true
        link?.close()
        link = nil
    }
}

/// The module itself, named once (the host compiles the app's own module with
/// its own loader).
let exactModule: ExactModule.Type = Module.self

private final class ZephBLELink: NSObject, CBCentralManagerDelegate, CBPeripheralDelegate {
    /// The two Companion service profiles, in the order they are tried.
    private enum Wire: String, CaseIterable {
        case modem = "ble-modem", nus = "ble-nus"

        /// 0 is the service, 1 the write characteristic (host → Companion),
        /// 2 the notify one (Companion → host).
        func uuid(_ index: Int) -> CBUUID {
            switch self {
            case .modem: return CBUUID(string: "7a657068-6262-530\(index)-8000-00805f9b34fb")
            case .nus: return CBUUID(string: "6e40000\(index + 1)-b5a3-f393-e0a9-e50e24dcca9e")
            }
        }
    }

    typealias Send = ([String: Any]) -> Void
    typealias Fail = (String) -> Void

    private var central: CBCentralManager?
    private var peer: CBPeripheral?
    /// A peripheral is not picked again until its cancellation has drained.
    private var retiring: CBPeripheral?
    private var wire: Wire = .modem
    private var rx: CBCharacteristic?
    private var tx: CBCharacteristic?
    private var connected = false
    private var syncing = false
    private var awaitingSelf = false
    /// The connection attempt's id, kept while its link lives: it is the
    /// snapshot's `connectionId` and the guard against a stale callback.
    private var attempt: Int?
    private var nextAttempt = 0
    private var connectReply: (Send, Fail)?
    /// The attempt that owns the handshake in flight, so a late notification
    /// callback from an earlier link cannot answer a newer connect.
    private var handshake: Int?
    private var syncToken: UUID?
    /// The first pairing happens inside the handshake and includes typing the
    /// PIN in the system's prompt, so nothing before `connected` is hurried.
    private static let pairingPatience = 60.0
    private var contacts: [String: String] = [:]
    private var radioNodes: [String: String] = [:]
    private var radioFrames: [String] = []
    private var radioActive = false
    private var progressFloor = 0
    private var selected = ""
    private var lastNusTimestamp: Int64 = 0
    private var name = ""
    private var writes: [Write] = []
    private var writing: Write?
    /// B1 requests, one at a time as `modules/web/index.js`'s `b1Queue` does:
    /// the BBS is a single-turn node, so a second DM waits its turn instead
    /// of interleaving with the one in flight.
    private var lines: [Line] = []
    private var lineInFlight: Line?
    /// The sequence whose reply is being awaited, so a message from the node
    /// that answers an earlier or unknown request changes nothing.
    private var awaitingSeq: Int?
    private var replyParts: [Int: String] = [:]
    private var replyPartCount = 0
    private var waitRound = 0
    private var candidates: [(peripheral: CBPeripheral, label: String)] = []
    private var discoveryStarted = false
    #if os(iOS) && canImport(UIKit)
    private var backgroundObserver: NSObjectProtocol?
    private var picker: UIAlertController?
    #endif
    private let changed: (String) -> Void

    private struct Write {
        let id = UUID()
        let bytes: Data
        var done: (() -> Void)? = nil
        var fail: Fail? = nil
        var prepare: (() -> String?)? = nil
    }

    private static let contactChanged = "El contacto del repetidor BBS cambió antes del envío."

    private static let sysOpDeleteReplies: Set<String> = [
    "SysOp OK.", "Solo SysOp.",
    "SysOp only.", "Error al publicar (tablero lleno o invalido).",
    "Post failed (invalid board or full).", "Acceso denegado: usuario baneado.",
    "Access denied: banned user.", "Espera un poco (limite de envio).",
    "Slow down (rate limit).", "BBS privada. Envia: /pass <clave>",
    "Private BBS. Send: /pass <key>", "Comando invalido. Envia ? o /menu.",
    "Invalid command. Send ? or /menu.",
    ]

    private struct Line {
        let token = UUID()
        let seq: Int
        let expectedContactPk: String?
        let frame: Data
        var timeout: Double
        let send: Send
        let fail: Fail
        // Only NUS uses these: the line's attempts and their acknowledgements.
        var sends = 1
        var acks: Set<UInt32> = []
        var confirmed = false
        /// No more retransmissions.
        var done = false
        var fenced = false
        var awaitingSent = false
    }

    // A BBS line over NUS goes on air three times at most, waiting what the Companion estimates.
    private static let maxSends = 3
    private static let retryWait = 4.0...20.0
    private static let retryMargin = 5.0
    /// A delivered line: the BBS may still have to resend a lost reply.
    private static let confirmedWait = 30.0

    init(changed: @escaping (String) -> Void) {
        self.changed = changed
        super.init()
        #if os(iOS) && canImport(UIKit)
        backgroundObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
        ) { [weak self] _ in
            guard let self, self.busy else { return }
            self.down("Se cerró la conexión Bluetooth al pasar a segundo plano.")
        }
        #endif
    }

    deinit {
        #if os(iOS) && canImport(UIKit)
        if let backgroundObserver { NotificationCenter.default.removeObserver(backgroundObserver) }
        #endif
    }

    private func signal() {
        changed("ble")
        changed("ble-ready")
    }

    /// Ends the link at the session's end. Main thread, as every module entry is.
    func close() {
        guard central != nil || peer != nil || connected || connectReply != nil else { return }
        down("Se cerró la conexión Bluetooth.")
    }

    /// Something is running: an attempt, a pick, a link or a request.
    private var busy: Bool {
        attempt != nil || peer != nil || connected || connectReply != nil
            || lineInFlight != nil || !lines.isEmpty
    }

    // MARK: - Snapshot

    private func snapshot() -> [String: Any] {
        let keys = contacts.keys.sorted { a, b in
            let lhs = contacts[a] ?? "", rhs = contacts[b] ?? ""
            if isBBS(lhs) != isBBS(rhs) { return isBBS(lhs) }
            let order = lhs.localizedCaseInsensitiveCompare(rhs)
            return order == .orderedSame ? a < b : order == .orderedAscending
        }
        let supported = central.map { ![.unsupported, .unauthorized].contains($0.state) } ?? true
        #if os(macOS)
        // The Mac's picker is the app's own screen, as on Linux and Windows.
        let picking = attempt != nil && peer == nil
        let devices = picking ? candidates.map { ["id": $0.peripheral.identifier.uuidString, "name": $0.label] } : []
        #else
        let picking = false
        let devices: [[String: String]] = []
        #endif
        return [
            "picking": picking, "devices": devices,
            "supported": supported, "multipart": true, "connected": connected, "mode": wire.rawValue,
            "connectionId": connected ? attempt ?? 0 : 0,
            "deviceName": name, "selectedContactPk": selected,
            "selectedContactName": contacts[selected] ?? "", "syncingContacts": syncing,
            "syncProgressText": syncing ? "Sincronizando contactos (\(contacts.count))…" : "",
            "bleTrace": "", "contacts": keys.map { ["pkHex": $0, "name": contacts[$0] ?? ""] }
        ]
    }

    private func isBBS(_ value: String) -> Bool {
        value.range(of: "zbbs", options: .caseInsensitive) != nil
    }

    // MARK: - Requests

    func handle(_ request: [String: Any], send: @escaping Send, fail: @escaping Fail) {
        let disconnected = "El Companion no está conectado por Bluetooth."
        switch request["op"] as? String {
        case "ble_radio":
            guard connected, wire == .nus, !syncing, let id = attempt,
                  (request["connectionId"] as? NSNumber)?.intValue == id else { fail(disconnected); return }
            if request["list"] as? Bool == true { send(["nodes": Array(radioNodes.values)]); return }
            guard let raw = request["frame"] as? [NSNumber] else {
                let frames = radioFrames
                radioFrames.removeAll()
                send(["frames": frames])
                return
            }
            guard let code = raw.first?.intValue, [2, 26, 50].contains(code), raw.count <= 153 else {
                fail("Trama no válida."); return
            }
            if code == 26 { radioActive = true; radioFrames.removeAll() }
            enqueue(Write(bytes: Data(raw.map { $0.uint8Value }), done: { send([:]) }, fail: fail))
        case "ble_status": send(snapshot())
        case "ble_connect":
            #if os(iOS) && canImport(UIKit)
            guard UIApplication.shared.applicationState == .active else {
                fail("Abre la aplicación para elegir un Companion por Bluetooth."); return
            }
            let patience = 45.0
            #else
            let patience = 90.0
            #endif
            // "Change or reconnect" lets the current link go and chooses again.
            let replacing = connected
            if replacing { down("Se cerró la conexión Bluetooth para cambiar de Companion.") }
            #if os(macOS)
            // Letting go ends while the person chooses; `connect(to:)` checks it.
            let free = attempt == nil
            #else
            let free = attempt == nil && (replacing || retiring == nil)
            #endif
            guard free else {
                fail("Espera a que termine la operación Bluetooth anterior."); return
            }
            nextAttempt += 1
            let id = nextAttempt
            attempt = id
            connectReply = (send, fail)
            if let central { startScan(central) }
            else { central = CBCentralManager(delegate: self, queue: .main) }
            changed("ble")
            DispatchQueue.main.asyncAfter(deadline: .now() + patience) { [weak self] in
                guard let self, self.attempt == id, self.peer == nil, !self.connected else { return }
                self.down("No se eligió ningún Companion a tiempo.")
            }
        #if os(macOS)
        case "ble_pick":
            guard let raw = request["id"] as? String, let device = UUID(uuidString: raw), let id = attempt, peer == nil,
                  candidates.contains(where: { $0.peripheral.identifier == device }) else {
                fail("La selección Bluetooth ya no está disponible."); return
            }
            connect(to: device, attempt: id)
            changed("ble")
            send(snapshot())
        case "ble_pick_cancel":
            if attempt != nil, peer == nil { down("Se canceló la selección de Bluetooth.") }
            send(snapshot())
        #endif
        case "ble_disconnect":
            // Idle bridge: nothing to end, and no refresh to announce.
            if busy { down("Se cerró la conexión Bluetooth.") }
            send(snapshot())
        case "ble_select_contact":
            // The app awaits this without a catch: with no link it is a read, as on the other hosts.
            guard connected else { send(snapshot()); return }
            guard let raw = request["pkHex"] as? String, let key = contactKey(raw) else {
                fail("Elige un contacto BBS válido."); return
            }
            selected = key
            if lineInFlight?.expectedContactPk != key { lineInFlight?.done = true }
            signal()
            send(snapshot())
        case "ble_refresh_contacts":
            // Like the web bridge: with no link this is a no-op, not a refusal.
            guard connected, peer != nil, rx != nil, !syncing else { send(snapshot()); return }
            beginSync()
            let listing = Data([wire == .modem ? 0x01 : 0x04])
            enqueue(Write(bytes: listing, done: { [weak self] in if let self { send(self.snapshot()) } },
                          fail: fail))
        case "ble_send_advert":
            guard connected else { fail(disconnected); return }
            if wire == .modem {
                send(["ok": true, "message": "El módem BBS no necesita anuncios."]); return
            }
            let flood = request["flood"] as? Bool ?? false
            enqueue(Write(bytes: Data([0x07, flood ? 1 : 0]),
                          done: { send(["ok": true, "message": "Anuncio enviado desde el Companion."]) },
                          fail: fail))
        case "ble_send_and_wait":
            guard connected else { fail(disconnected); return }
            sendLine(request, send: send, fail: fail)
        default: fail("Operación Bluetooth no compatible.")
        }
    }

    /// A contact key is six bytes of hex; the app gets it from a snapshot, so
    /// normalising is enough and an unknown (desynced) key is still usable.
    private func contactKey(_ raw: String) -> String? {
        let key = raw.lowercased()
        guard key.count == 12, key.allSatisfy({ $0.isHexDigit }) else { return nil }
        return key
    }

    // MARK: - Discovery and the picker

    private func startScan(_ manager: CBCentralManager) {
        guard let id = attempt, peer == nil, !discoveryStarted else { return }
        switch manager.state {
        case .poweredOn:
            discoveryStarted = true
            manager.scanForPeripherals(withServices: Wire.allCases.map { $0.uuid(0) })
            #if os(iOS) && canImport(UIKit)
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in
                self?.showPicker(for: id)
            }
            #else
            _ = id
            #endif
        case .unknown, .resetting: break
        default: down("Bluetooth no está disponible. Revisa los permisos y activalo.")
        }
    }

    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        switch central.state {
        case .poweredOn: startScan(central)
        case .poweredOff, .unsupported, .unauthorized:
            // Losing Bluetooth ends whatever was running; an idle bridge stays idle.
            if busy { down("Bluetooth no está disponible. Revisa los permisos y activalo.") }
        default: break
        }
        // Nothing can be cancelled while Bluetooth is off, so no cancellation is
        // left to drain either.
        if central.state != .poweredOn { retiring = nil }
    }

    func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral,
                        advertisementData: [String: Any], rssi RSSI: NSNumber) {
        guard attempt != nil, peer == nil, central.state == .poweredOn, central.isScanning,
              candidates.count < 12,
              !candidates.contains(where: { $0.peripheral.identifier == peripheral.identifier }) else { return }
        let rawName = (advertisementData[CBAdvertisementDataLocalNameKey] as? String) ?? peripheral.name ?? ""
        let cleaned = String(rawName.unicodeScalars.filter {
            !CharacterSet.controlCharacters.contains($0)
        }).trimmingCharacters(in: .whitespacesAndNewlines)
        let label = cleaned.isEmpty ? "Companion sin nombre" : String(cleaned.prefix(48))
        candidates.append((peripheral, label))
        #if os(macOS)
        changed("ble")
        #endif
    }

    #if os(iOS) && canImport(UIKit)
    private func showPicker(for id: Int) {
        guard attempt == id, peer == nil, let central, central.state == .poweredOn else { return }
        central.stopScan()
        guard !candidates.isEmpty else {
            down("No se encontraron dispositivos Companion cercanos."); return
        }
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .filter { $0.activationState == .foregroundActive }
        guard UIApplication.shared.applicationState == .active,
              scenes.count == 1, let scene = scenes.first,
              let root = scene.windows.first(where: { $0.isKeyWindow })?.rootViewController else {
            down("No se puede mostrar el selector Bluetooth en esta ventana."); return
        }
        var presenter = root
        while let presented = presenter.presentedViewController { presenter = presented }
        guard !(presenter is UIAlertController), presenter.viewIfLoaded?.window?.windowScene === scene,
              !presenter.isBeingDismissed, !presenter.isBeingPresented else {
            down("No se puede mostrar el selector Bluetooth ahora."); return
        }
        let alert = UIAlertController(title: "Elige un Companion", message: nil, preferredStyle: .alert)
        for (index, candidate) in candidates.enumerated() {
            let deviceID = candidate.peripheral.identifier
            alert.addAction(UIAlertAction(title: "\(index + 1). \(candidate.label)", style: .default) {
                [weak self, weak alert, weak scene] _ in
                guard let alert, let scene else { return }
                self?.choosePeripheral(deviceID, attempt: id, picker: alert, scene: scene)
            })
        }
        alert.addAction(UIAlertAction(title: "Cancelar", style: .cancel) { [weak self, weak alert] _ in
            guard let self, let alert, self.attempt == id, self.picker === alert else { return }
            self.picker = nil
            self.down("Se canceló la selección de Bluetooth.")
        })
        picker = alert
        presenter.present(alert, animated: true)
    }

    private func choosePeripheral(_ deviceID: UUID, attempt id: Int, picker alert: UIAlertController,
                                  scene: UIWindowScene) {
        guard attempt == id, picker === alert, peer == nil else { return }
        picker = nil
        guard UIApplication.shared.applicationState == .active, scene.activationState == .foregroundActive else {
            down("La selección Bluetooth ya no está disponible."); return
        }
        connect(to: deviceID, attempt: id)
    }
    #endif

    private func connect(to deviceID: UUID, attempt id: Int) {
        guard retiring == nil, let central, central.state == .poweredOn,
              let candidate = candidates.first(where: { $0.peripheral.identifier == deviceID }) else {
            down("La selección Bluetooth ya no está disponible."); return
        }
        let peripheral = candidate.peripheral
        central.stopScan()
        candidates.removeAll()
        peer = peripheral
        name = candidate.label
        peripheral.delegate = self
        central.connect(peripheral)
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.pairingPatience) { [weak self] in
            guard let self, self.attempt == id, !self.connected else { return }
            self.down("No se pudo conectar con el Companion a tiempo.")
        }
    }

    // MARK: - Connection

    func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        guard peer === peripheral else { return }
        peripheral.discoverServices(Wire.allCases.map { $0.uuid(0) })
    }

    func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
        ended(peripheral, "No se pudo conectar con el Companion.")
    }

    func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
        ended(peripheral, "Se perdió la conexión Bluetooth con el Companion.")
    }

    private func ended(_ peripheral: CBPeripheral, _ reason: String) {
        if retiring === peripheral { retiring = nil }
        if peer === peripheral { down(reason, cancel: false) }
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        guard peer === peripheral else { return }
        for mode in Wire.allCases {
            if error == nil, let service = peripheral.services?.first(where: { $0.uuid == mode.uuid(0) }) {
                wire = mode
                peripheral.discoverCharacteristics([mode.uuid(1), mode.uuid(2)], for: service)
                return
            }
        }
        down("No se encontró un servicio Bluetooth compatible.")
    }

    private func tryNUS(_ peripheral: CBPeripheral) {
        if wire == .modem, let service = peripheral.services?.first(where: { $0.uuid == Wire.nus.uuid(0) }) {
            rx = nil
            tx = nil
            wire = .nus
            peripheral.discoverCharacteristics([wire.uuid(1), wire.uuid(2)], for: service)
        } else {
            down("No se encontraron características Bluetooth compatibles.")
        }
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        guard peer === peripheral, service.uuid == wire.uuid(0) else { return }
        guard error == nil,
              let input = service.characteristics?.first(where: { $0.uuid == wire.uuid(1) }),
              let output = service.characteristics?.first(where: { $0.uuid == wire.uuid(2) }),
              input.properties.contains(.write),
              !output.properties.intersection([.notify, .indicate]).isEmpty else {
            tryNUS(peripheral); return
        }
        rx = input
        tx = output
        peripheral.setNotifyValue(true, for: output)
    }

    /// The handshake runs only once the Companion's notifications are
    /// confirmed, so no early frame from the node is lost. `handshake` ties
    /// the files it enqueues to this attempt: a callback left over from an
    /// earlier link can neither start one nor answer a newer connect.
    func peripheral(_ peripheral: CBPeripheral, didUpdateNotificationStateFor characteristic: CBCharacteristic, error: Error?) {
        guard peer === peripheral, tx === characteristic else { return }
        guard error == nil, characteristic.isNotifying else {
            if connected { down("Se interrumpieron las notificaciones Bluetooth.") }
            else { tryNUS(peripheral) }
            return
        }
        guard !connected, !syncing, handshake == nil, let id = attempt else { return }
        handshake = id
        beginSync()
        let ready: () -> Void = { [weak self] in
            guard let self, self.handshake == id, let reply = self.connectReply else { return }
            self.handshake = nil
            self.connectReply = nil
            self.connected = true
            if self.syncing { self.awaitContacts() }
            self.signal()
            reply.0(self.snapshot())
        }
        if wire == .modem {
            enqueue(Write(bytes: Data([0x03])))
            enqueue(Write(bytes: Data([0x01]), done: ready))
        } else {
            awaitingSelf = true
            enqueue(Write(bytes: Data([0x01, 3, 0, 0, 0, 0, 0, 0x5a]), done: ready))
        }
    }

    private func beginSync() {
        syncing = true
        contacts.removeAll()
        radioNodes.removeAll()
        progressFloor = 0
        awaitContacts()
        signal()
    }

    /// The limit is on silence, not on the whole list: each contact that
    /// arrives starts it again, so a long list on a slow link still finishes.
    private func awaitContacts() {
        let id = UUID()
        syncToken = id
        DispatchQueue.main.asyncAfter(deadline: .now() + (connected ? 30 : Self.pairingPatience)) { [weak self] in
            guard let self, self.syncToken == id else { return }
            self.down("El Companion no terminó de sincronizar los contactos a tiempo.")
        }
    }

    private func finishSync() {
        guard syncing else { return }
        syncing = false
        syncToken = nil
        if contacts[selected] == nil { selected = "" }
        signal()
        if wire == .nus, connected { syncNext() }
    }

    /// A status refresh per contact would flood `context.changed`; the link
    /// sheet needs progress, so announce a named BBS contact or each block.
    private func noteProgress(_ page: [String: String]) {
        guard page.values.contains(where: isBBS) || contacts.count >= progressFloor + 40 else { return }
        progressFloor = contacts.count
        changed("ble")
    }

    // MARK: - Serialized writes

    private func enqueue(_ write: Write) {
        guard let peer, let rx, write.bytes.count <= peer.maximumWriteValueLength(for: .withResponse) else {
            if let fail = write.fail { fail("La trama supera el tamaño admitido por Bluetooth.") }
            else { down("La trama Bluetooth supera el tamaño admitido.") }
            return
        }
        guard writes.count < 32 else {
            if let fail = write.fail { fail("La cola de escrituras Bluetooth está llena.") }
            else { down("La cola de escrituras Bluetooth está llena.") }
            return
        }
        writes.append(write)
        pump(peer, rx)
    }

    private func pump(_ peer: CBPeripheral, _ rx: CBCharacteristic) {
        while self.peer === peer, self.rx === rx, writing == nil, !writes.isEmpty {
            let write = writes.removeFirst()
            if let reason = write.prepare?() {
                write.fail?(reason)
                continue
            }
            writing = write
            peer.writeValue(write.bytes, for: rx, type: .withResponse)
            let id = write.id
            DispatchQueue.main.asyncAfter(deadline: .now() + (connected ? 8 : Self.pairingPatience)) { [weak self] in
                guard let self, self.writing?.id == id else { return }
                self.down("La escritura Bluetooth no terminó a tiempo.")
            }
            return
        }
    }

    func peripheral(_ peripheral: CBPeripheral, didWriteValueFor characteristic: CBCharacteristic, error: Error?) {
        guard peer === peripheral, rx === characteristic, let write = writing else { return }
        if error != nil { down("Falló la escritura Bluetooth."); return }
        writing = nil
        write.done?()
        if peer === peripheral { pump(peripheral, characteristic) }
    }

    // MARK: - Teardown

    /// Ends the link once. The pending connect, every pending B1 request and
    /// every write still queued are failed here and nowhere else, so no
    /// request is answered twice and none is left waiting.
    private func down(_ reason: String, cancel: Bool = true) {
        central?.stopScan()
        if let peer {
            peer.delegate = nil
            if cancel, central?.state == .poweredOn {
                retiring = peer
                central?.cancelPeripheralConnection(peer)
                releaseRetiring(peer)
            }
        }
        peer = nil
        rx = nil
        tx = nil
        connected = false
        syncing = false
        awaitingSelf = false
        syncToken = nil
        attempt = nil
        handshake = nil
        candidates.removeAll()
        discoveryStarted = false
        #if os(iOS) && canImport(UIKit)
        let obsolete = picker
        picker = nil
        if let obsolete, !obsolete.isBeingDismissed,
           obsolete.presentingViewController?.presentedViewController === obsolete {
            obsolete.dismiss(animated: true)
        }
        #endif
        name = ""
        selected = ""
        contacts.removeAll()
        radioNodes.removeAll()
        radioFrames.removeAll()
        radioActive = false
        progressFloor = 0
        let connect = connectReply
        let current = lineInFlight
        let queued = lines
        let abandoned = (writing.map { [$0] } ?? []) + writes
        connectReply = nil
        lineInFlight = nil
        awaitingSeq = nil
        lines.removeAll()
        writing = nil
        writes.removeAll()
        connect?.1(reason)
        abandoned.forEach { $0.fail?(reason) }
        current?.fail(reason)
        queued.forEach { $0.fail(reason) }
        signal()
    }

    /// `cancelPeripheralConnection` reports no disconnection for a peripheral
    /// that never finished connecting, and a stuck `retiring` would refuse
    /// every later choice: release it after the callbacks have had time.
    private func releaseRetiring(_ peripheral: CBPeripheral) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
            guard let self, self.retiring === peripheral else { return }
            self.retiring = nil
        }
    }

    // MARK: - Wire formats

    private func hex(_ bytes: ArraySlice<UInt8>) -> String {
        bytes.map { String(format: "%02x", $0) }.joined()
    }

    private func text(_ bytes: ArraySlice<UInt8>) -> String {
        String(decoding: bytes, as: UTF8.self)
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
        guard peer === peripheral, tx === characteristic, error == nil,
              let data = characteristic.value, !data.isEmpty else { return }
        let bytes = [UInt8](data)
        if wire == .modem { modem(bytes) } else { nus(bytes) }
    }

    private func modem(_ bytes: [UInt8]) {
        switch bytes[0] {
        case 0x84 where bytes.count >= 8 && 8 + Int(bytes[7]) <= bytes.count:
            let label = text(bytes[8..<(8 + Int(bytes[7]))])
            if !label.isEmpty { name = label; changed("ble") }
        case 0x81 where syncing && bytes.count >= 3:
            var offset = 3
            var page: [String: String] = [:]
            for _ in 0..<Int(bytes[2]) {
                guard offset + 8 <= bytes.count else { return }
                let end = offset + 8 + Int(bytes[offset + 7])
                guard end <= bytes.count else { return }
                let key = hex(bytes[offset..<(offset + 6)])
                let label = text(bytes[(offset + 8)..<end])
                page[key] = label.isEmpty ? key : label
                offset = end
            }
            contacts.merge(page) { _, latest in latest }
            awaitContacts()
            if bytes[1] != 0 { finishSync() } else { noteProgress(page) }
        case 0x82 where bytes.count >= 2 && bytes[1] != 0:
            refuse(bytes[1])
        case 0x83 where bytes.count >= 13 && 13 + Int(bytes[12]) <= bytes.count:
            deliver(text(bytes[13..<(13 + Int(bytes[12]))]), from: hex(bytes[1..<7]))
        default: break
        }
    }

    private func nus(_ bytes: [UInt8]) {
        // The time fences each line: what answers an earlier write comes before it, the line's answer after.
        if bytes[0] == 0x09 { lineInFlight?.fenced = true; return }
        if bytes[0] == 0x06 || bytes[0] == 0x01, let line = lineInFlight, line.fenced, line.awaitingSent {
            lineSent(bytes)
            return
        }
        if bytes[0] == 0x82, bytes.count >= 5 { confirmDelivery(number(bytes, at: 1)) }
        let kind: UInt8 = bytes[0] == 7 && bytes.count > 8 ? bytes[8] :
            (bytes[0] == 16 && bytes.count > 11 ? bytes[11] : 0)
        if radioActive && ([1, 6, 0x85, 0x86, 0x8c].contains(bytes[0]) || kind == 1 || kind == 2) {
            if radioFrames.count >= 100 { radioFrames.removeFirst() }
            radioFrames.append(hex(bytes[...]))
        }
        switch bytes[0] {
        case 0x05 where awaitingSelf:
            awaitingSelf = false
            if syncing { awaitContacts() }
            enqueue(Write(bytes: Data([0x04])))
        case 0x8a where !syncing && bytes.count >= 132 && (1...3).contains(bytes[33]):
            let end = bytes[100..<132].firstIndex(of: 0) ?? 132
            if bytes[33] != 1 || isBBS(text(bytes[100..<end])) {
                enqueue(Write(bytes: Data([0x1e] + bytes[1..<33])))
            }
        case 0x03 where !awaitingSelf && bytes.count >= 132:
            let key = hex(bytes[1..<7])
            radioNodes[key] = (2...3).contains(bytes[33]) ? String(bytes[33]) + hex(bytes[1..<33]) : nil
            let end = bytes[100..<132].firstIndex(of: 0) ?? 132
            let label = text(bytes[100..<end])
            contacts[key] = label.isEmpty ? key : label
            if !syncing { changed("ble") } else { awaitContacts(); noteProgress([key: label]) }
        case 0x04 where !awaitingSelf:
            finishSync()
        // An empty message still leaves others waiting behind it.
        case 0x10:
            if kind == 0, bytes.count >= 17 { deliver(text(bytes[16...]), from: hex(bytes[4..<10])) }
            if !syncing { syncNext() }
        case 0x07:
            if kind == 0, bytes.count >= 14 { deliver(text(bytes[13...]), from: hex(bytes[1..<7])) }
            if !syncing { syncNext() }
        case 0x83, 0x08, 0x11:
            if !syncing { syncNext() }
        default: break
        }
    }

    private func syncNext() {
        guard connected, wire == .nus else { return }
        enqueue(Write(bytes: Data([0x0a])))
    }

    // MARK: - B1 requests

    private func sendLine(_ request: [String: Any], send: @escaping Send, fail: @escaping Fail) {
        guard !syncing else {
            fail("Espera a que termine la sincronización de contactos y vuelve a intentar."); return
        }
        var expectedContactPk: String?
        if let claim = request["expectedContactPk"] {
            guard let key = claim as? String, key.utf8.elementsEqual(selected.utf8) else {
                fail(Self.contactChanged); return
            }
            expectedContactPk = key
        }
        guard !selected.isEmpty else {
            fail("Elige primero el contacto del repetidor BBS."); return
        }
        // A request from a link that has already ended must not reach this one.
        if let raw = request["connectionId"],
           let supplied = (raw as? NSNumber)?.intValue ?? (raw as? Int) {
            guard supplied == attempt else { fail("La conexión Bluetooth cambió."); return }
        }
        guard let line = request["line"] as? String, let seq = request["seq"] as? Int else {
            fail("Trama o secuencia BBS no válida para esta conexión."); return
        }
        let valid: Bool
        switch seq {
        case -1:
            valid = line == "/sys poll"
        case 0:
            valid = line.range(of: #"^/sys del [1-9][0-9]{0,2} [1-9][0-9]{0,9}$"#, options: .regularExpression) != nil
        default:
            valid = line.hasPrefix("@B1:") && line.split(separator: ":", omittingEmptySubsequences: false)
                .dropFirst(2).first.map(String.init) == String(seq)
        }
        guard valid else { fail("Trama o secuencia BBS no válida para esta conexión."); return }
        if seq <= 0 {
            guard let claim = request["expectedContactPk"] as? String, claim == selected else {
                fail(Self.contactChanged); return
            }
            expectedContactPk = claim
        }
        guard lineInFlight?.seq != seq, !lines.contains(where: { $0.seq == seq }) else {
            fail("La secuencia BBS \(seq) ya está en curso."); return
        }
        guard lines.count < 32 else {
            fail("Hay demasiadas consultas BBS en cola."); return
        }
        guard let key = contactKey(expectedContactPk ?? selected) else { fail("Contacto BBS no válido."); return }
        var contact: [UInt8] = []
        var cursor = key.startIndex
        while cursor < key.endIndex {
            guard let end = key.index(cursor, offsetBy: 2, limitedBy: key.endIndex),
                  let byte = UInt8(key[cursor..<end], radix: 16) else {
                fail("Contacto BBS no válido."); return
            }
            contact.append(byte)
            cursor = end
        }
        guard contact.count == 6 else { fail("Contacto BBS no válido."); return }
        let payload = Array(line.utf8)
        let frame: [UInt8]
        if wire == .modem {
            guard payload.count <= 255 else { fail("La trama BBS es demasiado larga."); return }
            frame = [0x02] + contact + [UInt8(payload.count)] + payload
        } else {
            lastNusTimestamp = max(lastNusTimestamp + 1, Int64(Date().timeIntervalSince1970))
            let time = UInt32(truncatingIfNeeded: lastNusTimestamp)
            let timestamp = (0..<4).map { UInt8(truncatingIfNeeded: time >> ($0 * 8)) }
            frame = [0x02, 0, 0] + timestamp + contact + payload
        }
        let timeout = Double(min(60_000, max(1, request["timeoutMs"] as? Int ?? 12_000))) / 1_000
        lines.append(Line(seq: seq, expectedContactPk: key, frame: Data(frame),
                          timeout: timeout, send: send, fail: fail))
        pumpLine()
    }

    /// Sends the next B1 request if the node is idle. The reply or the timeout
    /// clears `lineInFlight`, and whatever waited behind it goes next.
    private func pumpLine() {
        guard lineInFlight == nil, !lines.isEmpty else { return }
        let line = lines.removeFirst()
        if let expected = line.expectedContactPk, !expected.utf8.elementsEqual(selected.utf8) {
            line.fail(Self.contactChanged)
            pumpLine()
            return
        }
        lineInFlight = line
        replyParts = [:]
        let token = line.token
        let beginWaiting = { [weak self] in
            guard let self else { return }
            self.awaitingSeq = line.seq
            self.expire(line)
        }
        var prepare: (() -> String?)?
        if let expected = line.expectedContactPk {
            // A line can wait again behind a contact sync or another GATT write.
            // Do not await its reply or start its timeout until it can actually send.
            prepare = { [weak self] in
                guard let self, expected.utf8.elementsEqual(self.selected.utf8) else {
                    return Self.contactChanged
                }
                beginWaiting()
                return nil
            }
        } else {
            beginWaiting()
        }
        if wire == .nus { fence() }
        enqueue(Write(bytes: line.frame, fail: { [weak self] reason in
            guard let self, let current = self.lineInFlight, current.token == token else { return }
            self.lineInFlight = nil
            self.awaitingSeq = nil
            current.fail(reason)
            self.pumpLine()
        }, prepare: prepare))
    }

    // MARK: - Retransmission

    private func fence() {
        lineInFlight?.fenced = false
        lineInFlight?.awaitingSent = true
        enqueue(Write(bytes: Data([0x05]), fail: { _ in }))
    }

    private func number(_ bytes: [UInt8], at start: Int) -> UInt32 {
        (0..<4).reduce(UInt32(0)) { $0 | UInt32(bytes[start + $1]) << (8 * $1) }
    }

    /// The Companion's answer to the line: what to expect as acknowledgement, and for how long.
    private func lineSent(_ bytes: [UInt8]) {
        lineInFlight?.awaitingSent = false
        guard bytes[0] == 0x06, bytes.count >= 10, var line = lineInFlight else { return }
        line.acks.insert(number(bytes, at: 2))
        lineInFlight = line
        guard !line.done else { return }
        let estimate = Double(number(bytes, at: 6)) / 1_000
        let wait = min(Self.retryWait.upperBound, max(Self.retryWait.lowerBound, estimate))
        // The last send also gets the whole estimate before anyone gives up.
        expire(line, atLeast: wait + Self.retryMargin)
        guard line.sends < Self.maxSends else { return }
        let token = line.token
        DispatchQueue.main.asyncAfter(deadline: .now() + wait) { [weak self] in self?.resend(token) }
    }

    /// Every attempt keeps the timestamp: the BBS acknowledges a retry without running it again.
    private func resend(_ token: UUID) {
        guard connected, var line = lineInFlight, line.token == token, !line.done,
              line.expectedContactPk == selected else { return }
        line.sends += 1
        lineInFlight = line
        expire(line)
        var frame = [UInt8](line.frame)
        frame[2] = UInt8(line.sends - 1)
        fence()
        enqueue(Write(bytes: Data(frame), fail: { _ in }, prepare: { [weak self] in
            // Dropped if it stopped mattering while it waited here.
            guard let self, let current = self.lineInFlight, current.token == token, !current.done,
                  current.expectedContactPk == self.selected else {
                // Never written: the next SENT or ERR is not this line's.
                if self?.lineInFlight?.token == token { self?.lineInFlight?.awaitingSent = false }
                return ""
            }
            return nil
        }))
    }

    private func confirmDelivery(_ ack: UInt32) {
        guard var line = lineInFlight, !line.confirmed, line.acks.contains(ack) else { return }
        line.confirmed = true
        line.done = true
        line.timeout = max(line.timeout, Self.confirmedWait)
        lineInFlight = line
        expire(line)
    }

    private func deliver(_ message: String, from sender: String) {
        if let seq = awaitingSeq, seq <= 0, let waiter = lineInFlight, waiter.seq == seq {
            let reply = message.trimmingCharacters(in: .whitespacesAndNewlines)
            let matches: Bool
            if seq == 0 {
                matches = Self.sysOpDeleteReplies.contains(reply)
            } else {
                switch reply {
                case "Encuesta u opcion invalida.", "Invalid poll or option.": matches = true
                case "SysOp OK.", "Post failed (invalid board or full).",
                     "Error al publicar (tablero lleno o invalido).": matches = false
                default: matches = Self.sysOpDeleteReplies.contains(reply)
                }
            }
            guard sender == waiter.expectedContactPk, sender == selected, matches else { return }
            lineInFlight = nil
            awaitingSeq = nil
            waiter.send(["ok": true, "line": reply])
            pumpLine()
            return
        }
        guard let range = message.range(of: "@B1:") else { return }
        let line = String(message[range.lowerBound...])
        let fields = line.split(separator: ":", omittingEmptySubsequences: false)
        // `@B1:OK:<seq>:<page>/<pages>:…`, the shape `parseB1Response` reads. A
        // message carrying another sequence is not this request's answer.
        guard fields.count >= 4, ["OK", "ERR", "PART"].contains(fields[1]),
              let seq = Int(fields[2]), seq == awaitingSeq,
              let waiter = lineInFlight, waiter.seq == seq, sender == waiter.expectedContactPk else { return }
        lineInFlight?.done = true
        var reply = [line]
        if fields[1] == "PART" {
            // "@B1:PART:<seq>:<i>/<n>:<chunk>", in any order: the reply is all of them.
            let position = fields[3].split(separator: "/").compactMap { Int($0) }
            guard position.count == 2, (1...6).contains(position[1]), (1...position[1]).contains(position[0]),
                  replyParts.isEmpty || replyPartCount == position[1] else { return }
            replyPartCount = position[1]
            guard replyParts[position[0]] == nil else { return }
            replyParts[position[0]] = line
            guard replyParts.count == position[1] else { expire(waiter); return }
            reply = (1...position[1]).compactMap { replyParts[$0] }
        }
        lineInFlight = nil
        awaitingSeq = nil
        waiter.send(reply.count > 1 ? ["ok": true, "line": reply[0], "lines": reply] : ["ok": true, "line": reply[0]])
        pumpLine()
    }

    /// The modem said it will not send the request in flight, so no reply is coming.
    private func refuse(_ status: UInt8) {
        guard let current = lineInFlight, awaitingSeq == current.seq else { return }
        lineInFlight = nil
        awaitingSeq = nil
        switch status {
        case 1: current.fail("El Companion no tiene ese contacto BBS. Actualiza los contactos y vuelve a elegirlo.")
        case 2: current.fail("El Companion no pudo enviar el mensaje por LoRa.")
        default: current.fail("El Companion no aceptó el mensaje BBS.")
        }
        pumpLine()
    }

    /// Only this request times out; the link itself is CoreBluetooth's to report.
    /// A part of a long reply starts the wait again.
    private func expire(_ line: Line, atLeast: Double = 0) {
        waitRound += 1
        let round = waitRound
        DispatchQueue.main.asyncAfter(deadline: .now() + max(line.timeout, atLeast)) { [weak self] in
            guard let self, self.waitRound == round,
                  let current = self.lineInFlight, current.token == line.token else { return }
            self.lineInFlight = nil
            self.awaitingSeq = nil
            current.fail("El Companion no respondió a tiempo (secuencia \(line.seq)).")
            self.pumpLine()
        }
    }
}
