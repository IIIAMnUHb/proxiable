package io.github.iiiamnuhb.proxiable

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build

class ProxiableApp : Application() {
    companion object {
        const val CHANNEL_ID = "proxy"
    }

    override fun onCreate() {
        super.onCreate()
        if (Build.VERSION.SDK_INT >= 26) {
            val ch = NotificationChannel(CHANNEL_ID, getString(R.string.channel_name), NotificationManager.IMPORTANCE_LOW)
            ch.setShowBadge(false)
            getSystemService(NotificationManager::class.java).createNotificationChannel(ch)
        }
    }
}

/** Restarts the proxy after reboot or app update if it was running. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val p = Prefs(context)
        if (p.autostart && p.wantRunning && ConnectionCode.parse(p.code) != null) {
            try { ProxyService.start(context) } catch (_: Exception) { /* background start not allowed */ }
        }
    }
}
