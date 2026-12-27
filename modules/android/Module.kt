@file:Suppress("DEPRECATION", "OVERRIDE_DEPRECATION") // Platform Fragment, CDM result and pre-API 33 GATT writes.

package exact.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.Fragment
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.BluetoothStatusCodes
import android.bluetooth.le.ScanFilter
import android.bluetooth.le.ScanResult
import android.companion.AssociationInfo
import android.companion.AssociationRequest
import android.companion.BluetoothLeDeviceFilter
import android.companion.CompanionDeviceManager
import android.content.Intent
import android.content.IntentSender
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.ParcelUuid
import dev.exact.canvas.ExactModule
import dev.exact.canvas.ExactReply
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import java.util.regex.Pattern

// ZephCore's own dual-BLE modem profile, then MeshCore's NUS companion profile.
private val modem = listOf("5300", "5301", "5302").map { UUID.fromString("7a657068-6262-$it-8000-00805f9b34fb") }
private val nus = (1..3).map { UUID.fromString("6e40000$it-b5a3-f393-e0a9-e50e24dcca9e") }
private val cccd = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")
private val bbsName = Regex("zbbs", RegexOption.IGNORE_CASE)
private const val lost = "Se perdió la conexión Bluetooth con el Companion."
private const val closed = "Se desconectó el Companion."
private const val replaced = "Se reemplazó la conexión Bluetooth."
private const val contactChanged = "El contacto del repetidor BBS cambió antes del envío."
// A full modem B1 frame is 176 B and an NUS contact packet is 132 B before ATT overhead, so
// the link asks for a payload that carries both and falls back to 23 B when nothing answers.
private const val mtuRequest = 517
private const val mtuFallbackMs = 3_000L
// The first pairing happens inside the handshake and includes typing the PIN, so nothing
// before the link is open is hurried.
private const val pairingMs = 60_000L
// A BBS line over NUS goes on air three times at most, waiting what the Companion estimates.
private const val maxSends = 3
private const val retryMinMs = 4_000L
private const val retryMaxMs = 20_000L
private const val retryMarginMs = 5_000L
// A delivered line: the BBS may still have to resend a lost reply.
private const val confirmedWaitMs = 30_000L
private const val hexDigits = "0123456789abcdef"
private fun bytes(vararg values: Int) = ByteArray(values.size) { values[it].toByte() }
private fun ByteArray.u(i: Int) = this[i].toInt() and 255
private fun ByteArray.u32(at: Int) = (0..3).sumOf { u(at + it).toLong() shl (it * 8) }
private fun ByteArray.hex(from: Int, end: Int) = buildString((end - from) * 2) {
    for (i in from until end) {
        val b = this@hex[i].toInt() and 255
        append(hexDigits[b shr 4]).append(hexDigits[b and 15])
    }
}
private fun ByteArray.text(from: Int, end: Int = size) = decodeToString(from, end)

internal fun dmFrame(isNus: Boolean, pk: String, line: String, seconds: Long): ByteArray {
    val clean = pk.lowercase()
    require(clean.length == 12 && clean.all { it in hexDigits }) { "El contacto BBS no es válido." }
    val key = ByteArray(6) { clean.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
    val text = line.encodeToByteArray()
    require(isNus || text.size <= 255) { "El mensaje es demasiado largo para el módem Bluetooth." }
    return if (isNus) bytes(2, 0, 0) + ByteArray(4) { (seconds shr (it * 8)).toByte() } + key + text
    else bytes(2) + key + bytes(text.size) + text
}

// `@B1:OK:<seq>:<page>/<pages>:…`, the shape the app's `parseB1Response` reads. A message
// carrying another sequence, or too few fields for that parser, is not this answer.
internal fun matchingLine(text: String, seq: Int): String? {
    val start = text.indexOf("@B1:")
    if (start < 0) return null
    val line = text.substring(start)
    val fields = line.split(':')
    if (fields.size < 4 || (fields[1] != "OK" && fields[1] != "ERR" && fields[1] != "PART") || fields[2] != seq.toString()) return null
    return line
}

private val sysOpDeleteCommand = Regex("""/sys del [1-9][0-9]{0,2} [1-9][0-9]{0,9}""")
private val sysOpDeleteReplies = setOf(
    "SysOp OK.", "Solo SysOp.",
    "SysOp only.", "Error al publicar (tablero lleno o invalido).",
    "Post failed (invalid board or full).", "Acceso denegado: usuario baneado.",
    "Access denied: banned user.", "Espera un poco (limite de envio).",
    "Slow down (rate limit).", "BBS privada. Envia: /pass <clave>",
    "Private BBS. Send: /pass <key>", "Comando invalido. Envia ? o /menu.",
    "Invalid command. Send ? or /menu.",
)

// The fragment exists only to receive Android's permission and system chooser results.
// A restored fragment has no owner and never starts a new connection.
class BleChooser : Fragment() {
    internal var permission: ((Boolean) -> Unit)? = null
    internal var selection: ((Intent?) -> Unit)? = null
    private var resumeSelection: (() -> Unit)? = null
    internal var stopped: (() -> Unit)? = null
    internal var destroyed: (() -> Unit)? = null
    override fun onRequestPermissionsResult(code: Int, permissions: Array<out String>, results: IntArray) {
        if (code == 1) permission?.also { permission = null }?.invoke(results.firstOrNull() == PackageManager.PERMISSION_GRANTED)
    }
    override fun onActivityResult(code: Int, result: Int, data: Intent?) {
        if (code != 2 || selection == null) return
        resumeSelection = { selection?.also { selection = null }?.invoke(data.takeIf { result == Activity.RESULT_OK }) }
        if (isResumed) deliverSelection()
    }
    private fun deliverSelection() { resumeSelection?.also { resumeSelection = null }?.invoke() }
    override fun onResume() { super.onResume(); deliverSelection() }
    override fun onDestroy() {
        super.onDestroy()
        resumeSelection = null
        destroyed?.invoke()
    }
    override fun onStop() { super.onStop(); stopped?.invoke() }
}

@SuppressLint("MissingPermission") // GATT starts only after the runtime permission gate; revocation tears it down.
class Module : ExactModule() {
    private val main = Handler(Looper.getMainLooper())
    private var nextId = 0L
    private var link: Link? = null
    private var destroyed = false
    private val adapter get() = context.application.getSystemService(BluetoothManager::class.java)?.adapter
    // `device.bluetooth` derives BLUETOOTH_CONNECT and the Companion Device Setup
    // feature, and no scan or location permission: the association chooser is the
    // only discovery this module does, and the OS owns it.
    private fun supported() = !context.agent && adapter != null &&
        context.application.packageManager.let {
            it.hasSystemFeature(PackageManager.FEATURE_COMPANION_DEVICE_SETUP) &&
                it.hasSystemFeature(PackageManager.FEATURE_BLUETOOTH_LE)
        }
    private fun changed() { context.changed("ble"); context.changed("ble-ready") }

    private class Write(
        val data: ByteArray,
        val done: (() -> Unit)? = null,
        val reply: ExactReply? = null,
        val started: (() -> Unit)? = null,
        val send: Send? = null,
    )
    private class Send(
        val seq: Int, val data: ByteArray, var timeout: Long, val reply: ExactReply,
        val expectedContactPk: String?,
    ) {
        fun matchesContact(selected: String) = expectedContactPk == null || expectedContactPk == selected
        var armed = false
        var written = false
        var response: List<String>? = null
        var timer: Runnable? = null
        // Only NUS uses these: the line's attempts and their acknowledgements.
        var sends = 1
        val acks = mutableSetOf<Long>()
        var confirmed = false
        var done = false // No more retransmissions.
        var fenced = false
        var awaitingSent = false
        var retry: Runnable? = null
        private val parts = sortedMapOf<Int, String>()
        private var partCount = 0

        /**
         * The whole reply once `line` completes it. A long one comes as
         * "@B1:PART:<seq>:<i>/<n>:<chunk>" frames, in any order; `more` runs for each that leaves others to come.
         */
        fun collect(line: String, more: () -> Unit): List<String>? {
            if (!line.startsWith("@B1:PART:")) return listOf(line)
            val (index, count) = line.split(':')[3].split('/').mapNotNull { it.toIntOrNull() }
                .takeIf { it.size == 2 } ?: return null
            if (count !in 1..6 || index !in 1..count || (parts.isNotEmpty() && partCount != count)) return null
            partCount = count
            if (parts.putIfAbsent(index, line) != null) return null
            if (parts.size < count) { more(); return null }
            return parts.values.toList()
        }
    }
    private class Link(val id: Long, var opening: ExactReply?) {
        var chooser: BleChooser? = null
        var gatt: BluetoothGatt? = null
        var rx: BluetoothGattCharacteristic? = null
        var tx: BluetoothGattCharacteristic? = null
        var isNus = false
        var profile = 0
        var awaitingCccd = false
        var connected = false
        var syncing = false
        var awaitSelf = false
        var discovering = false
        var mtu = 23
        var name = "Companion"
        var selected = ""
        val contacts = linkedMapOf<String, String>()
        val radioNodes = linkedMapOf<String, String>()
        val radioFrames = ArrayDeque<String>()
        var radioActive = false
        var numExpected = 0L
        var numReceived = 0
        val writes = ArrayDeque<Write>()
        var writing: Write? = null
        val sends = ArrayDeque<Send>()
        var sending: Send? = null
        var stageTimer: Runnable? = null
        var writeTimer: Runnable? = null
        var syncTimer: Runnable? = null
        var mtuTimer: Runnable? = null
    }

    private fun snapshot(): JSONObject {
        val l = link
        val contacts = JSONArray()
        l?.contacts?.entries?.sortedWith(
            compareBy<Map.Entry<String, String>> { !bbsName.containsMatchIn(it.value) }
                .thenBy(String.CASE_INSENSITIVE_ORDER) { it.value },
        )?.forEach { contacts.put(JSONObject().put("pkHex", it.key).put("name", it.value)) }
        return JSONObject().put("supported", supported()).put("multipart", true).put("connected", l?.connected == true)
            .put("connectionId", if (l?.connected == true) l.id else 0L)
            .put("mode", if (l?.isNus == true) "ble-nus" else "ble-modem")
            .put("deviceName", l?.name.orEmpty())
            .put("selectedContactPk", l?.selected.orEmpty())
            .put("selectedContactName", l?.contacts?.get(l.selected).orEmpty())
            .put("syncingContacts", l?.syncing == true).put("contacts", contacts).put("bleTrace", "")
            .put("syncProgressText", if (l?.syncing != true) "" else if (l.numExpected > 0) {
                "Sincronizando contactos: ${l.numReceived} / ${l.numExpected}…"
            } else "Sincronizando contactos (${l.numReceived} recibidos)…")
    }

    override fun later(request: JSONObject, reply: ExactReply) {
        if (destroyed) { reply.fail(lost); return }
        when (request.optString("op")) {
            "ble_radio" -> {
                val l = readyLink(reply) ?: return
                if (!l.isNus || l.syncing || request.optLong("connectionId", -1) != l.id) {
                    reply.fail("Enlace NUS no disponible."); return
                }
                val data = request.optJSONArray("frame")
                if (request.optBoolean("list")) {
                    reply.send(JSONObject().put("nodes", JSONArray(l.radioNodes.values)))
                } else if (data == null) {
                    val frames = JSONArray(l.radioFrames.toList())
                    l.radioFrames.clear()
                    reply.send(JSONObject().put("frames", frames))
                } else {
                    if (data.length() !in 1..153 || data.optInt(0) !in listOf(2, 26, 50)) {
                        reply.fail("Trama no válida."); return
                    }
                    val frame = ByteArray(data.length()) { data.optInt(it).toByte() }
                    if (frame.u(0) == 26) { l.radioActive = true; l.radioFrames.clear() }
                    write(l, Write(frame, { reply.send(JSONObject()) }, reply))
                }
            }
            "ble_status" -> reply.send(snapshot())
            "ble_connect" -> connect(reply)
            "ble_disconnect" -> { link?.let { down(it, closed) }; reply.send(snapshot()) }
            "ble_select_contact" -> {
                // The app awaits this without a catch, so it answers like the web bridge: the
                // snapshot's own list is the source of truth and a send refuses an unknown key.
                link?.takeIf { it.connected }?.let { l ->
                    l.selected = request.optString("pkHex")
                    l.sending?.takeIf { !it.matchesContact(l.selected) }?.let(::stopResending)
                    changed()
                }
                reply.send(snapshot())
            }
            "ble_refresh_contacts" -> {
                val l = link?.takeIf { it.connected }
                // Also awaited without a catch: no live link or a sync already running is a read.
                if (l == null || l.syncing) { reply.send(snapshot()); return }
                startSync(l, false)
                write(l, Write(bytes(if (l.isNus) 4 else 1), { reply.send(snapshot()) }, reply))
            }
            "ble_send_advert" -> {
                val l = readyLink(reply) ?: return
                fun done(message: String) = reply.send(JSONObject().put("ok", true).put("message", message))
                if (!l.isNus) done("El módem Bluetooth no necesita un anuncio.")
                else write(
                    l,
                    Write(bytes(7, if (request.optBoolean("flood")) 1 else 0), { done("Anuncio enviado desde el Companion.") }, reply),
                )
            }
            "ble_send_and_wait" -> send(request, reply)
            else -> reply.fail("Operación Bluetooth no compatible.")
        }
    }

    private fun readyLink(reply: ExactReply): Link? = link?.takeIf { it.connected }.also {
        if (it == null) reply.fail("El Companion no está conectado por Bluetooth.")
    }

    private fun timer(ms: Long, action: () -> Unit) = Runnable(action).also { main.postDelayed(it, ms) }
    private fun cancel(timer: Runnable?) { timer?.let { main.removeCallbacks(it) } }
    private fun stage(l: Link, ms: Long, reason: String) {
        cancel(l.stageTimer)
        l.stageTimer = timer(ms) { down(l, reason) }
    }

    private fun connect(reply: ExactReply) {
        if (destroyed) { reply.fail(lost); return }
        if (!supported()) { reply.fail("Este dispositivo no admite Bluetooth para el Companion."); return }
        // The chooser needs a window that is really on screen; a dialog stealing focus does not
        // mean the app is away, so visibility is read from the decor view instead.
        val screen = context.activity?.takeUnless {
            it.isFinishing || it.isDestroyed || it.window?.decorView?.isShown != true
        }
        if (screen == null) {
            reply.fail("Abre la aplicación para conectar el Companion.")
            return
        }
        // A new connect takes the link over, as the web bridge's `connectBle` does: the
        // previous session is closed first, so none of its callbacks can answer this one.
        link?.let { down(it, replaced) }
        val l = Link(++nextId, reply)
        link = l
        stage(l, 90_000, "No se completó la selección del Companion a tiempo.")
        try {
            val chooser = BleChooser()
            l.chooser = chooser
            // Leaving the app ends a live link; the chooser activity's own stop happens before any GATT exists.
            chooser.stopped = { if (l.gatt != null) down(l, lost) }
            chooser.destroyed = { down(l, lost) }
            val fm = screen.fragmentManager
            val retired = fm.fragments.filterIsInstance<BleChooser>()
            val tx = fm.beginTransaction()
            retired.forEach { tx.remove(it) }
            tx.add(chooser, "zephbbs-ble-${l.id}").commitNow()
            val grant = Manifest.permission.BLUETOOTH_CONNECT
            if (Build.VERSION.SDK_INT >= 31 && screen.checkSelfPermission(grant) != PackageManager.PERMISSION_GRANTED) {
                chooser.permission = { granted ->
                    if (granted) choose(l, chooser) else down(l, "No se concedió permiso para conectar por Bluetooth.")
                }
                chooser.requestPermissions(arrayOf(grant), 1)
            } else choose(l, chooser)
        } catch (_: RuntimeException) { down(l, "No se pudo abrir el selector Bluetooth.") }
    }

    private fun choose(l: Link, chooser: BleChooser) {
        if (link !== l || !chooser.isAdded) return
        try {
            if (adapter?.isEnabled != true) { down(l, "Activa Bluetooth antes de conectar el Companion."); return }
            val cd = chooser.activity.getSystemService(CompanionDeviceManager::class.java)
                ?: error("CompanionDeviceManager")
            val request = AssociationRequest.Builder().setSingleDevice(false)
            for (service in listOf(modem.first(), nus.first())) {
                val filter = ScanFilter.Builder().setServiceUuid(ParcelUuid(service)).build()
                request.addDeviceFilter(BluetoothLeDeviceFilter.Builder().setScanFilter(filter).build())
            }
            request.addDeviceFilter(
                BluetoothLeDeviceFilter.Builder().setNamePattern(Pattern.compile("^(MeshCore|ZephCore|Zephta).*")).build(),
            )
            chooser.selection = { data ->
                if (link === l) try {
                    val scan = data?.getParcelableExtra<ScanResult>(CompanionDeviceManager.EXTRA_DEVICE)
                    val association = if (Build.VERSION.SDK_INT >= 33) {
                        data?.getParcelableExtra(CompanionDeviceManager.EXTRA_ASSOCIATION, AssociationInfo::class.java)
                    } else null
                    val address: String? = association?.deviceMacAddress?.toString() ?: scan?.device?.address
                    val device = scan?.device ?: address?.let { adapter?.getRemoteDevice(it) }
                    if (device == null) down(l, "Se canceló la selección del Companion.") else openGatt(l, device)
                } catch (_: RuntimeException) { down(l, "No se pudo conectar por Bluetooth.") }
            }
            cd.associate(request.build(), object : CompanionDeviceManager.Callback() {
                private var launched = false
                private fun launch(sender: IntentSender) {
                    if (link !== l || launched) return
                    launched = true
                    try { chooser.startIntentSenderForResult(sender, 2, null, 0, 0, 0, null) }
                    catch (_: Exception) { down(l, "No se pudo abrir el selector Bluetooth.") }
                }
                override fun onDeviceFound(chooserLauncher: IntentSender) = launch(chooserLauncher)
                override fun onAssociationPending(intentSender: IntentSender) = launch(intentSender)
                override fun onFailure(error: CharSequence?) { down(l, "No se pudo buscar un Companion por Bluetooth.") }
            }, main)
        } catch (_: RuntimeException) { down(l, "No se pudo buscar un Companion por Bluetooth.") }
    }

    private fun openGatt(l: Link, device: BluetoothDevice) {
        l.name = device.name ?: "Companion"
        stage(l, pairingMs, "No se pudo iniciar la conexión Bluetooth a tiempo.")
        l.gatt = device.connectGatt(context.application, false, callbacks(l), BluetoothDevice.TRANSPORT_LE)
        if (l.gatt == null) down(l, lost)
    }

    private fun callbacks(l: Link) = object : BluetoothGattCallback() {
        // A callback from a replaced connection never reaches the link that owns the id.
        private fun dispatch(g: BluetoothGatt, work: () -> Unit) {
            main.post {
                if (link === l && l.gatt === g) try { work() }
                catch (_: RuntimeException) { down(l, lost) }
            }
        }
        override fun onConnectionStateChange(g: BluetoothGatt, status: Int, state: Int) = dispatch(g) {
            if (status != BluetoothGatt.GATT_SUCCESS || state == BluetoothProfile.STATE_DISCONNECTED) {
                down(l, lost)
                return@dispatch
            }
            if (state != BluetoothProfile.STATE_CONNECTED) return@dispatch
            // Ask for a payload that fits every frame, then discover even when the stack
            // reports no MTU change at all.
            g.requestMtu(mtuRequest)
            cancel(l.mtuTimer)
            l.mtuTimer = timer(mtuFallbackMs) { if (l.rx == null && l.gatt === g) discover(l, g) }
        }
        override fun onMtuChanged(g: BluetoothGatt, mtu: Int, status: Int) = dispatch(g) {
            cancel(l.mtuTimer)
            // A negotiation that answers after the fallback still bounds what this link can carry.
            if (status == BluetoothGatt.GATT_SUCCESS && mtu > l.mtu) l.mtu = mtu
            if (l.rx == null) discover(l, g)
        }
        override fun onServicesDiscovered(g: BluetoothGatt, status: Int) = dispatch(g) {
            l.discovering = false
            if (status != BluetoothGatt.GATT_SUCCESS) down(l, lost) else subscribe(l, g)
        }
        override fun onDescriptorWrite(g: BluetoothGatt, descriptor: BluetoothGattDescriptor, status: Int) = dispatch(g) {
            val tx = l.tx
            val isOurCccd = descriptor.uuid == cccd && tx != null && descriptor.characteristic?.uuid == tx.uuid
            if (!isOurCccd || !l.awaitingCccd) return@dispatch
            l.awaitingCccd = false
            if (status == BluetoothGatt.GATT_SUCCESS) handshake(l)
            else if (l.profile == 0) {
                // The modem profile is unusable here, so NUS is the next profile, not a retry.
                l.rx = null
                l.tx = null
                subscribe(l, g, 1)
            } else down(l, "No se pudieron activar las notificaciones Bluetooth.")
        }
        override fun onCharacteristicWrite(g: BluetoothGatt, char: BluetoothGattCharacteristic, status: Int) = dispatch(g) {
            val w = l.writing
            if (l.rx?.uuid == char.uuid && w != null) {
                if (status != BluetoothGatt.GATT_SUCCESS) down(l, "No se pudo enviar el mensaje Bluetooth.")
                else {
                    cancel(l.writeTimer)
                    l.writing = null
                    w.done?.invoke()
                    pump(l)
                }
            }
        }
        override fun onCharacteristicChanged(g: BluetoothGatt, char: BluetoothGattCharacteristic, value: ByteArray) {
            val copy = value.copyOf()
            dispatch(g) { if (l.tx?.uuid == char.uuid) receive(l, copy) }
        }
        override fun onCharacteristicChanged(g: BluetoothGatt, char: BluetoothGattCharacteristic) {
            val copy = char.value?.copyOf() ?: return
            dispatch(g) { if (l.tx?.uuid == char.uuid) receive(l, copy) }
        }
    }

    private fun discover(l: Link, g: BluetoothGatt) {
        if (l.discovering || l.rx != null) return
        l.discovering = true
        if (!g.discoverServices()) {
            l.discovering = false
            down(l, "No se pudieron buscar los servicios Bluetooth.")
        }
    }
    private fun subscribe(l: Link, g: BluetoothGatt, from: Int = 0) {
        var needsPayload = false
        for (index in from..1) {
            val uuids = if (index == 0) modem else nus
            val svc = g.getService(uuids[0]) ?: continue
            val rx = svc.getCharacteristic(uuids[1]) ?: continue
            val tx = svc.getCharacteristic(uuids[2]) ?: continue
            val desc = tx.getDescriptor(cccd) ?: continue
            val config = when {
                tx.properties and BluetoothGattCharacteristic.PROPERTY_NOTIFY != 0 ->
                    BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                tx.properties and BluetoothGattCharacteristic.PROPERTY_INDICATE != 0 ->
                    BluetoothGattDescriptor.ENABLE_INDICATION_VALUE
                else -> continue
            }
            val writable = BluetoothGattCharacteristic.PROPERTY_WRITE or
                BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE
            if (rx.properties and writable == 0) continue
            // A contact packet (132 B) is one notification, so NUS needs a payload that carries it.
            if (index == 1 && l.mtu < 135) { needsPayload = true; continue }
            l.rx = rx
            l.tx = tx
            l.profile = index
            l.isNus = index == 1
            l.awaitingCccd = true
            val enabled = g.setCharacteristicNotification(tx, true) && if (Build.VERSION.SDK_INT >= 33) {
                g.writeDescriptor(desc, config) == BluetoothStatusCodes.SUCCESS
            } else {
                desc.value = config
                g.writeDescriptor(desc)
            }
            if (enabled) return
            l.awaitingCccd = false
            l.rx = null
            l.tx = null
        }
        if (needsPayload) {
            down(l, "El Companion necesita un tamaño de paquete Bluetooth mayor del que ofrece este teléfono.")
        } else down(l, "El Companion no ofrece un servicio Bluetooth compatible.")
    }

    // The handshake runs only after the CCCD write confirmed notifications, so no early
    // frame is lost and a replaced link can never start one.
    private fun handshake(l: Link) {
        startSync(l, l.isNus)
        val opened = {
            cancel(l.stageTimer)
            l.connected = true
            if (l.syncing) awaitContacts(l)
            changed()
            l.opening?.also { l.opening = null }?.send(snapshot())
            Unit
        }
        if (l.isNus) write(l, Write(bytes(1, 3, 0, 0, 0, 0, 0, 0x5a), opened))
        else {
            write(l, Write(bytes(3)))
            write(l, Write(bytes(1), opened))
        }
    }

    private fun write(l: Link, item: Write) {
        if (link !== l) {
            if (item.send != null) item.send.reply.fail(lost) else item.reply?.fail(lost)
            return
        }
        if (l.writes.size >= 32) {
            item.send?.reply?.fail("La cola Bluetooth está llena.")
            item.reply?.fail("La cola Bluetooth está llena.")
            down(l, "La cola Bluetooth está llena.")
            return
        }
        l.writes.addLast(item)
        pump(l)
    }
    private fun pump(l: Link) {
        if (link !== l || l.writing != null || l.writes.isEmpty()) return
        val g = l.gatt ?: return
        val rx = l.rx ?: return
        val w = l.writes.removeFirst()
        // A request that already timed out must not reach the wire after its successor.
        val s = w.send
        if (s != null) {
            // A retransmission that stopped mattering while it waited here is dropped, not failed.
            if (l.sending !== s || (s.sends > 1 && (s.done || !s.matchesContact(l.selected)))) {
                s.awaitingSent = false // Never written: the next SENT or ERR is not this line's.
                pump(l)
                return
            }
            // A send may wait here behind a refresh, advert or other GATT write.
            if (!s.matchesContact(l.selected)) {
                cancel(s.timer)
                l.sending = null
                s.reply.fail(contactChanged)
                sendNext(l)
                pump(l)
                return
            }
        }
        l.writing = w
        val type = writeType(rx)
        val accepted = try {
            if (Build.VERSION.SDK_INT >= 33) g.writeCharacteristic(rx, w.data, type) == BluetoothStatusCodes.SUCCESS
            else {
                rx.writeType = type
                rx.value = w.data
                g.writeCharacteristic(rx)
            }
        } catch (_: RuntimeException) { false }
        if (!accepted) down(l, "No se pudo enviar el mensaje Bluetooth.")
        else {
            // Both write types report onCharacteristicWrite, and the stack is busy until then.
            w.started?.invoke()
            l.writeTimer = timer(if (l.connected) 8_000 else pairingMs) { down(l, "La escritura Bluetooth no terminó a tiempo.") }
        }
    }

    private fun writeType(rx: BluetoothGattCharacteristic) =
        if (rx.properties and BluetoothGattCharacteristic.PROPERTY_WRITE != 0) {
            BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
        } else BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE

    private fun startSync(l: Link, awaitSelf: Boolean) {
        l.syncing = true
        l.awaitSelf = awaitSelf
        l.contacts.clear()
        l.radioNodes.clear()
        l.numReceived = 0
        l.numExpected = 0
        awaitContacts(l)
        changed()
    }
    // The limit is on silence, not on the whole list: each contact that arrives starts it
    // again, so a long list on a slow link still finishes.
    private fun awaitContacts(l: Link) {
        cancel(l.syncTimer)
        l.syncTimer = timer(if (l.connected) 40_000 else pairingMs) {
            down(l, "No se completó la sincronización de contactos a tiempo.")
        }
    }
    private fun finishSync(l: Link) {
        if (!l.syncing || l.awaitSelf) return
        cancel(l.syncTimer)
        l.syncing = false
        if (l.selected !in l.contacts) l.selected = ""
        changed()
        if (l.isNus) write(l, Write(bytes(10)))
    }
    private fun receive(l: Link, data: ByteArray) {
        if (data.isEmpty()) return
        if (!l.isNus) when (data.u(0)) {
            0x84 -> if (data.size >= 8 && 8 + data.u(7) <= data.size) {
                l.name = data.text(8, 8 + data.u(7)).ifEmpty { l.name }
                changed()
            }
            0x81 -> if (l.syncing && data.size >= 3) {
                var offset = 3
                val batch = mutableListOf<Pair<String, String>>()
                repeat(data.u(2)) {
                    if (offset + 8 > data.size) return
                    val end = offset + 8 + data.u(offset + 7)
                    if (end > data.size) return
                    val pk = data.hex(offset, offset + 6)
                    batch.add(pk to data.text(offset + 8, end).ifEmpty { pk })
                    offset = end
                }
                batch.forEach { (pk, name) -> l.contacts[pk] = name }
                l.numReceived += batch.size
                awaitContacts(l)
                if (data.u(1) != 0) finishSync(l) else changed()
            }
            0x82 -> if (data.size >= 2 && data.u(1) != 0) refuse(l, data.u(1))
            0x83 -> if (data.size >= 13 && 13 + data.u(12) <= data.size) deliver(l, data.text(13, 13 + data.u(12)), data.hex(1, 7))
        } else {
            val kind = when (data.u(0)) {
                7 -> data.getOrNull(8)?.toInt()
                16 -> data.getOrNull(11)?.toInt()
                else -> null
            }
            // The time fences each line: what answers an earlier write comes before it, the line's answer after.
            if (data.u(0) == 9) { l.sending?.fenced = true; return }
            if (data.u(0) == 6 || data.u(0) == 1) {
                l.sending?.takeIf { it.fenced && it.awaitingSent }?.let { lineSent(l, it, data); return }
            }
            if (data.u(0) == 0x82 && data.size >= 5) confirmDelivery(l, data.u32(1))
            if (l.radioActive && (data.u(0) in listOf(1, 6, 0x85, 0x86, 0x8c) || kind == 1 || kind == 2)) {
                if (l.radioFrames.size >= 100) l.radioFrames.removeFirst()
                l.radioFrames.addLast(data.hex(0, data.size))
            }
            when (data.u(0)) {
                5 -> if (l.awaitSelf) { l.awaitSelf = false; awaitContacts(l); write(l, Write(bytes(4))) }
                2 -> if (l.syncing && !l.awaitSelf && data.size >= 5) {
                    l.numExpected = (1..4).sumOf { data.u(it).toLong() shl ((it - 1) * 8) }
                    changed()
                }
                0x8a -> if (!l.syncing && data.size >= 132 && data.u(33) in 1..3) {
                    val name = data.text(100, 132).substringBefore('\u0000')
                    if (data.u(33) != 1 || bbsName.containsMatchIn(name)) write(l, Write(bytes(0x1e) + data.copyOfRange(1, 33)))
                }
                3 -> if (!l.awaitSelf && data.size >= 132) {
                    val pk = data.hex(1, 7)
                    if (data.u(33) in 2..3) l.radioNodes[pk] = data.u(33).toString() + data.hex(1, 33)
                    else l.radioNodes.remove(pk)
                    val end = (100 until 132).firstOrNull { data[it] == 0.toByte() } ?: 132
                    l.contacts[pk] = data.text(100, end).ifEmpty { pk }
                    if (l.syncing) { l.numReceived++; awaitContacts(l) }
                    if (!l.syncing || l.numReceived % 40 == 0 || bbsName.containsMatchIn(l.contacts.getValue(pk))) changed()
                }
                4 -> finishSync(l)
                0x83, 8, 0x11 -> if (l.connected && !l.syncing) write(l, Write(bytes(10)))
                7, 0x10 -> {
                    val offset = if (data.u(0) == 7) 13 else 16
                    val keyOffset = offset - 12
                    if (kind == 0 && data.size > offset) deliver(l, data.text(offset), data.hex(keyOffset, keyOffset + 6))
                    if (l.connected && !l.syncing) write(l, Write(bytes(10)))
                }
            }
        }
    }

    private var lastNusTimestamp = 0L

    private fun send(request: JSONObject, reply: ExactReply) {
        val l = readyLink(reply) ?: return
        val recipient = l.selected
        val expectedContactPk = if (request.has("expectedContactPk")) {
            val expected = request.opt("expectedContactPk")
            if (expected !is String || expected != recipient) { reply.fail(contactChanged); return }
            expected
        } else null
        if (l.syncing) { reply.fail("Espera a que termine la sincronización de contactos."); return }
        if (recipient !in l.contacts) { reply.fail("Elige primero el contacto del repetidor BBS."); return }
        // The app names the session it built this request for; a request from a link that has
        // already ended must not reach this one. An absent id is not a claim about this link.
        val supplied = request.opt("connectionId")
        val claimed = when {
            supplied == null || supplied == JSONObject.NULL -> null
            supplied is Number -> supplied.toLong().toString()
            else -> supplied.toString()
        }
        if (claimed != null && claimed != l.id.toString()) { reply.fail(lost); return }
        val line = request.optString("line")
        val seq = request.optInt("seq", 1)
        val valid = when (seq) {
            -1 -> expectedContactPk != null && line == "/sys poll"
            0 -> expectedContactPk != null && sysOpDeleteCommand.matches(line)
            else -> line.startsWith("@B1:") && line.split(':', limit = 4).getOrNull(2) == seq.toString()
        }
        if (!valid) {
            reply.fail("La secuencia del mensaje BBS no es válida."); return
        }
        if (l.sending?.seq == seq || l.sends.any { it.seq == seq } || l.sends.size >= 16) {
            reply.fail("La secuencia está pendiente o la cola BBS está llena."); return
        }
        if (l.isNus) lastNusTimestamp = maxOf(lastNusTimestamp + 1, System.currentTimeMillis() / 1000)
        val data = try { dmFrame(l.isNus, recipient, line, lastNusTimestamp) }
        catch (e: IllegalArgumentException) { reply.fail(e.message ?: "El mensaje no es válido."); return }
        // A B1 frame is written, not notified: Android turns a characteristic that takes write
        // requests into as many ATT prepared writes as the frame needs, so only a stack restricted
        // to write-without-response is bound by the negotiated payload. The 512 B prepared-write
        // ceiling bounds the first case.
        val supportsWrite = (l.rx?.properties ?: 0) and BluetoothGattCharacteristic.PROPERTY_WRITE != 0
        val limit = if (supportsWrite) 512 else l.mtu - 3
        if (data.size > limit) { reply.fail("El mensaje es demasiado largo para esta conexión Bluetooth."); return }
        l.sends.addLast(Send(seq, data, request.optLong("timeoutMs", 12_000).coerceIn(1, 45_000), reply, recipient))
        sendNext(l)
    }
    // One B1 request at a time, as the app's serialized BBS queue expects.
    private fun sendNext(l: Link) {
        if (link !== l || l.sending != null || l.sends.isEmpty()) return
        val s = l.sends.removeFirst()
        if (!s.matchesContact(l.selected)) {
            s.reply.fail(contactChanged)
            sendNext(l)
            return
        }
        l.sending = s
        // Only this request times out: every sequence is unique for the session, so a late
        // reply to an abandoned sequence can never answer the next one.
        awaitReply(l, s)
        if (l.isNus) fence(l, s)
        write(l, Write(s.data, { s.written = true; resolveSend(l, s) }, started = { s.armed = true }, send = s))
    }
    private fun awaitReply(l: Link, s: Send, atLeastMs: Long = 0) {
        cancel(s.timer)
        s.timer = timer(maxOf(s.timeout, atLeastMs)) { expire(l, s) }
    }
    private fun fence(l: Link, s: Send) {
        s.fenced = false
        s.awaitingSent = true
        write(l, Write(bytes(5)))
    }
    private fun lineSent(l: Link, s: Send, data: ByteArray) {
        s.awaitingSent = false
        if (data.u(0) != 6 || data.size < 10) return
        s.acks.add(data.u32(2))
        if (s.done) return
        val wait = data.u32(6).coerceIn(retryMinMs, retryMaxMs)
        // The last send also gets the whole estimate before anyone gives up.
        awaitReply(l, s, wait + retryMarginMs)
        if (s.sends >= maxSends) return
        cancel(s.retry)
        s.retry = timer(wait) { resend(l, s) }
    }
    // Every attempt keeps the timestamp: the BBS acknowledges a retry without running it again.
    private fun resend(l: Link, s: Send) {
        if (link !== l || l.sending !== s || s.done || !s.matchesContact(l.selected)) return
        s.sends++
        awaitReply(l, s)
        fence(l, s)
        write(l, Write(s.data.copyOf().also { it[2] = (s.sends - 1).toByte() }, send = s))
    }
    private fun confirmDelivery(l: Link, ack: Long) {
        val s = l.sending?.takeIf { !it.confirmed && ack in it.acks } ?: return
        s.confirmed = true
        stopResending(s)
        s.timeout = maxOf(s.timeout, confirmedWaitMs)
        awaitReply(l, s)
    }
    private fun stopResending(s: Send) {
        s.done = true
        cancel(s.retry)
    }
    private fun expire(l: Link, s: Send) {
        if (link !== l || l.sending !== s) return
        stopResending(s)
        l.sending = null
        s.reply.fail("El Companion no respondió a tiempo (secuencia ${s.seq}).")
        sendNext(l)
    }
    // The modem said it will not send the request in flight, so no reply is coming.
    private fun refuse(l: Link, status: Int) {
        val s = l.sending?.takeIf { it.armed && it.response == null } ?: return
        cancel(s.timer)
        l.sending = null
        s.reply.fail(when (status) {
            1 -> "El Companion no tiene ese contacto BBS. Actualiza los contactos y vuelve a elegirlo."
            2 -> "El Companion no pudo enviar el mensaje por LoRa."
            else -> "El Companion no aceptó el mensaje BBS."
        })
        sendNext(l)
    }
    private fun deliver(l: Link, text: String, sender: String) {
        val s = l.sending?.takeIf { it.armed && it.response == null } ?: return
        s.response = if (s.seq <= 0) {
            if (sender != s.expectedContactPk || sender != l.selected) return
            val reply = text.trim()
            val matches = if (s.seq == 0) reply in sysOpDeleteReplies else when (reply) {
                "Encuesta u opcion invalida.", "Invalid poll or option." -> true
                "SysOp OK.", "Post failed (invalid board or full).", "Error al publicar (tablero lleno o invalido)." -> false
                else -> reply in sysOpDeleteReplies
            }
            reply.takeIf { matches }?.let { listOf(it) }
        } else if (sender == s.expectedContactPk) matchingLine(text, s.seq)?.let { line ->
            stopResending(s)
            s.collect(line) { awaitReply(l, s) }
        } else return
        resolveSend(l, s)
    }
    private fun resolveSend(l: Link, s: Send) {
        if (s.response != null) stopResending(s)
        val lines = s.response?.takeIf { s.written } ?: return
        cancel(s.timer)
        if (link !== l || l.sending !== s) return
        l.sending = null
        val answer = JSONObject().put("ok", true).put("line", lines.first())
        if (lines.size > 1) answer.put("lines", JSONArray(lines))
        s.reply.send(answer)
        sendNext(l)
    }

    private fun down(l: Link, reason: String) {
        if (link !== l) return
        link = null // Invalidate queued callbacks before closing anything or publishing status.
        cancel(l.stageTimer); cancel(l.writeTimer); cancel(l.syncTimer); cancel(l.mtuTimer)
        cancel(l.sending?.timer)
        cancel(l.sending?.retry)
        l.opening?.fail(reason)
        l.sending?.reply?.fail(reason)
        l.sends.forEach { it.reply.fail(reason) }
        l.writing?.reply?.fail(reason)
        l.writes.forEach { it.reply?.fail(reason) }
        l.writing = null
        l.writes.clear()
        l.sends.clear()
        l.sending = null
        l.gatt?.let { g ->
            runCatching { g.disconnect() }
            runCatching { g.close() }
        }
        // The system chooser's association is the user's own grant and this module never reads it
        // back, so nothing here reconnects on its own and nothing revokes it behind their back.
        l.chooser?.let { f ->
            f.permission = null; f.selection = null; f.stopped = null; f.destroyed = null
            // Called from a fragment's own stop callback too, where a transaction is refused.
            runCatching { f.fragmentManager?.beginTransaction()?.remove(f)?.commitAllowingStateLoss() }
        }
        changed()
    }
    override fun destroy() {
        destroyed = true
        link?.let { down(it, lost) }
    }
}
