package io.github.iiiamnuhb.proxiable

import android.content.Context

enum class NetMode(val wire: String) {
    MOBILE("mobile"), WIFI("wifi"), AUTO("auto");

    companion object {
        fun fromWire(s: String?): NetMode? = entries.firstOrNull { it.wire == s }
    }
}

class Prefs(ctx: Context) {
    private val sp = ctx.applicationContext.getSharedPreferences("proxiable", Context.MODE_PRIVATE)

    var code: String
        get() = sp.getString("code", "") ?: ""
        set(v) = sp.edit().putString("code", v).apply()

    var mode: NetMode
        get() = NetMode.fromWire(sp.getString("mode", null)) ?: NetMode.AUTO
        set(v) = sp.edit().putString("mode", v.wire).apply()

    /** Start automatically after reboot / app update (if it was running). */
    var autostart: Boolean
        get() = sp.getBoolean("autostart", true)
        set(v) = sp.edit().putBoolean("autostart", v).apply()

    /** The user pressed Start and has not pressed Stop. */
    var wantRunning: Boolean
        get() = sp.getBoolean("want_running", false)
        set(v) = sp.edit().putBoolean("want_running", v).apply()
}
