package io.github.iiiamnuhb.proxiable

import android.content.Context

object Ui {
    fun bytes(n: Long): String {
        var v = n.toDouble()
        val units = arrayOf("B", "KB", "MB", "GB", "TB")
        var i = 0
        while (v >= 1024 && i < units.size - 1) { v /= 1024; i++ }
        return if (i == 0 || v >= 100) "${v.toLong()} ${units[i]}" else String.format("%.1f %s", v, units[i])
    }

    fun netName(ctx: Context, wire: String?): String = when (wire) {
        "cellular" -> ctx.getString(R.string.net_cellular)
        "wifi" -> ctx.getString(R.string.net_wifi)
        "ethernet" -> "Ethernet"
        "vpn" -> "VPN"
        null -> "—"
        else -> wire
    }

    fun duration(ctx: Context, ms: Long): String {
        val s = ms / 1000
        return when {
            s < 60 -> ctx.getString(R.string.dur_s, s)
            s < 3600 -> ctx.getString(R.string.dur_m, s / 60)
            s < 86400 -> ctx.getString(R.string.dur_h, s / 3600, (s % 3600) / 60)
            else -> ctx.getString(R.string.dur_d, s / 86400, (s % 86400) / 3600)
        }
    }
}
