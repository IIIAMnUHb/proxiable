package io.github.iiiamnuhb.proxiable

import android.annotation.SuppressLint
import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.telephony.TelephonyManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject

/**
 * Foreground service that keeps the tunnel to the server alive, reconnecting
 * with backoff and following the selected network.
 */
class ProxyService : Service(), TunnelSession.Listener {

    companion object {
        private const val TAG = "ProxiableService"
        const val ACTION_START = "io.github.iiiamnuhb.proxiable.START"
        const val ACTION_STOP = "io.github.iiiamnuhb.proxiable.STOP"
        const val ACTION_MODE_CHANGED = "io.github.iiiamnuhb.proxiable.MODE_CHANGED"
        private const val NOTIF_ID = 1

        fun start(ctx: Context) {
            val i = Intent(ctx, ProxyService::class.java).setAction(ACTION_START)
            ContextCompat.startForegroundService(ctx, i)
        }

        fun stop(ctx: Context) {
            ctx.startService(Intent(ctx, ProxyService::class.java).setAction(ACTION_STOP))
        }

        /** Re-applies the network mode from [Prefs] if the service is running. */
        fun modeChanged(ctx: Context) {
            if (ServiceState.phase != ServiceState.Phase.STOPPED) {
                ctx.startService(Intent(ctx, ProxyService::class.java).setAction(ACTION_MODE_CHANGED))
            }
        }
    }

    private lateinit var prefs: Prefs
    private lateinit var selector: NetworkSelector
    private val main = Handler(Looper.getMainLooper())
    private var worker: Thread? = null
    @Volatile private var running = false
    @Volatile private var session: TunnelSession? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var lastStatusSent = 0L

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        prefs = Prefs(this)
        selector = NetworkSelector(this) { onNetworkChanged() }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                prefs.wantRunning = false
                shutdown()
                return START_NOT_STICKY
            }
            ACTION_MODE_CHANGED -> {
                if (running) applyMode()
                return START_STICKY
            }
        }
        // ACTION_START, or restart by the system after being killed (intent == null)
        goForeground()
        if (!running) startWorker()
        return START_STICKY
    }

    private fun goForeground() {
        val n = buildNotification()
        val type = if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
        ServiceCompat.startForeground(this, NOTIF_ID, n, type)
    }

    @SuppressLint("WakelockTimeout")
    private fun startWorker() {
        val code = ConnectionCode.parse(prefs.code)
        if (code == null) {
            ServiceState.phase = ServiceState.Phase.ERROR
            ServiceState.error = getString(R.string.err_bad_code)
            shutdown(keepError = true)
            return
        }
        running = true
        ServiceState.error = null
        ServiceState.server = code.display
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "proxiable:tunnel").apply { acquire() }
        @Suppress("DEPRECATION")
        wifiLock = (applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager)
            .createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "proxiable:wifi").apply { acquire() }
        selector.start(prefs.mode)
        worker = Thread({ loop(code) }, "proxiable-worker").apply { start() }
        main.post(tick)
    }

    private fun loop(code: ConnectionCode) {
        var backoff = 1000L
        while (running) {
            ServiceState.phase = ServiceState.Phase.WAITING_NETWORK
            ServiceState.network = null
            val network = selector.await(30000)
            if (!running) break
            if (network == null) continue

            ServiceState.phase = ServiceState.Phase.CONNECTING
            ServiceState.network = selector.describe(network)
            val s = TunnelSession(code, Route(network), helloPayload(code), this)
            session = s
            val started = System.currentTimeMillis()
            var fatal = false
            try {
                s.run()
            } catch (e: RejectedException) {
                ServiceState.error = e.message
                fatal = e.fatal
            } catch (e: Exception) {
                ServiceState.error = e.message ?: e.javaClass.simpleName
            } finally {
                accumulate(s)
                session = null
                ServiceState.connections = 0
                ServiceState.connectedSince = 0
            }
            if (!running) break
            if (fatal) {
                ServiceState.phase = ServiceState.Phase.ERROR
                main.post { updateNotification() }
                // unknown key or wrong certificate: retrying fast is pointless
                sleepInterruptibly(5 * 60 * 1000L)
                continue
            }
            if (System.currentTimeMillis() - started > 60000) backoff = 1000L
            ServiceState.phase = ServiceState.Phase.RETRYING
            ServiceState.retryAt = System.currentTimeMillis() + backoff
            sleepInterruptibly(backoff)
            backoff = (backoff * 2).coerceAtMost(30000L)
        }
    }

    private var accIn = 0L
    private var accOut = 0L
    private fun accumulate(s: TunnelSession) {
        accIn += s.bytesIn.get(); accOut += s.bytesOut.get()
        ServiceState.bytesIn = accIn; ServiceState.bytesOut = accOut
    }

    private fun sleepInterruptibly(ms: Long) {
        try { Thread.sleep(ms) } catch (_: InterruptedException) {}
    }

    private fun onNetworkChanged() {
        val s = session ?: run { worker?.interrupt(); return }
        if (s.route.network != selector.current) s.close("network changed")
    }

    private fun applyMode() {
        selector.start(prefs.mode)
        session?.close("mode changed")
        worker?.interrupt()
    }

    private fun shutdown(keepError: Boolean = false) {
        running = false
        main.removeCallbacks(tick)
        session?.close("stopped")
        selector.stop()
        worker?.interrupt()
        worker = null
        try { wakeLock?.takeIf { it.isHeld }?.release() } catch (_: Exception) {}
        try { wifiLock?.takeIf { it.isHeld }?.release() } catch (_: Exception) {}
        if (!keepError) ServiceState.phase = ServiceState.Phase.STOPPED
        ServiceState.connections = 0
        ServiceState.connectedSince = 0
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        if (running) shutdown()
        super.onDestroy()
    }

    // ---------- TunnelSession.Listener ----------
    override fun onConnected(session: TunnelSession, deviceName: String, mode: String?) {
        ServiceState.phase = ServiceState.Phase.CONNECTED
        ServiceState.error = null
        ServiceState.deviceName = deviceName
        ServiceState.connectedSince = System.currentTimeMillis()
        sendStatus(session)
        main.post { updateNotification() }
    }

    override fun onControl(session: TunnelSession, cmd: JSONObject) {
        Log.i(TAG, "control: $cmd")
        when (cmd.optString("cmd")) {
            "set_mode" -> NetMode.fromWire(cmd.optString("mode"))?.let { m ->
                if (m != prefs.mode) {
                    prefs.mode = m
                    main.post { applyMode() }
                }
            }
            "reconnect" -> session.close("reconnect requested")
            "refresh_status" -> sendStatus(session)
        }
    }

    // ---------- status ----------
    private fun helloPayload(code: ConnectionCode) = JSONObject().apply {
        put("key", code.key)
        put("v", Proto.VERSION)
        put("app", "Proxiable ${BuildConfig.VERSION_NAME}")
        put("mode", prefs.mode.wire)
        put("device", JSONObject().apply {
            put("manufacturer", Build.MANUFACTURER)
            put("model", Build.MODEL)
            put("android", "${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})")
        })
    }

    private fun sendStatus(s: TunnelSession) {
        lastStatusSent = System.currentTimeMillis()
        val st = JSONObject()
        st.put("mode", prefs.mode.wire)
        st.put("net", selector.describe(s.route.network) ?: "none")
        st.put("conns", s.activeStreams)
        try {
            val tm = getSystemService(Context.TELEPHONY_SERVICE) as TelephonyManager
            tm.networkOperatorName?.takeIf { it.isNotBlank() }?.let { st.put("carrier", it) }
            if (Build.VERSION.SDK_INT >= 28) tm.signalStrength?.level?.let { st.put("signal", it) }
        } catch (_: Exception) {}
        try {
            val bi = ContextCompat.registerReceiver(
                this, null, IntentFilter(Intent.ACTION_BATTERY_CHANGED), ContextCompat.RECEIVER_NOT_EXPORTED
            )
            if (bi != null) {
                val level = bi.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
                val scale = bi.getIntExtra(BatteryManager.EXTRA_SCALE, 100)
                if (level >= 0 && scale > 0) st.put("battery", level * 100 / scale)
                val plugged = bi.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0)
                st.put("charging", plugged != 0)
            }
        } catch (_: Exception) {}
        s.sendJson(Proto.STATUS, st)
    }

    private val tick = object : Runnable {
        override fun run() {
            val s = session
            if (s != null) {
                ServiceState.connections = s.activeStreams
                ServiceState.bytesIn = accIn + s.bytesIn.get()
                ServiceState.bytesOut = accOut + s.bytesOut.get()
                if (ServiceState.phase == ServiceState.Phase.CONNECTED &&
                    System.currentTimeMillis() - lastStatusSent > 30000) {
                    Thread { sendStatus(s) }.start()
                }
            }
            updateNotification()
            if (running) main.postDelayed(this, 2000)
        }
    }

    // ---------- notification ----------
    private fun buildNotification(): Notification {
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val stop = PendingIntent.getService(
            this, 1, Intent(this, ProxyService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val title = when (ServiceState.phase) {
            ServiceState.Phase.CONNECTED -> getString(R.string.st_connected)
            ServiceState.Phase.CONNECTING -> getString(R.string.st_connecting)
            ServiceState.Phase.WAITING_NETWORK -> getString(R.string.st_waiting_network)
            ServiceState.Phase.RETRYING -> getString(R.string.st_retrying)
            ServiceState.Phase.ERROR -> getString(R.string.st_error)
            ServiceState.Phase.STOPPED -> getString(R.string.st_starting)
        }
        val text = if (ServiceState.phase == ServiceState.Phase.CONNECTED) {
            getString(
                R.string.notif_connected_text,
                Ui.netName(this, ServiceState.network),
                ServiceState.connections,
                Ui.bytes(ServiceState.bytesIn + ServiceState.bytesOut)
            )
        } else ServiceState.error ?: ServiceState.server ?: ""
        return NotificationCompat.Builder(this, ProxiableApp.CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat)
            .setContentTitle(title)
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setContentIntent(open)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .addAction(0, getString(R.string.action_stop), stop)
            .build()
    }

    private fun updateNotification() {
        if (!running && ServiceState.phase != ServiceState.Phase.ERROR) return
        try {
            androidx.core.app.NotificationManagerCompat.from(this).notify(NOTIF_ID, buildNotification())
        } catch (_: SecurityException) { /* notifications not permitted */ }
    }
}
