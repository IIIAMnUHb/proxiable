package io.github.iiiamnuhb.proxiable

import android.util.Base64

/**
 * Connection code issued by the panel: base64("host:port|deviceKey|certPin").
 * certPin = first 16 bytes (hex) of SHA-256 of the server's TLS certificate.
 */
data class ConnectionCode(val host: String, val port: Int, val key: String, val pin: String) {
    val display: String get() = if (host.contains(':')) "[$host]:$port" else "$host:$port"

    companion object {
        fun parse(raw: String): ConnectionCode? = try {
            val cleaned = raw.trim().replace("\\s".toRegex(), "")
            val text = String(Base64.decode(cleaned, Base64.DEFAULT), Charsets.UTF_8)
            val parts = text.split('|')
            if (parts.size < 3) null else {
                val hp = parts[0]
                val idx = hp.lastIndexOf(':')
                val host = hp.substring(0, idx).removePrefix("[").removeSuffix("]")
                val port = hp.substring(idx + 1).toInt()
                val key = parts[1]
                val pin = parts[2].lowercase()
                if (host.isEmpty() || port !in 1..65535 || key.isEmpty() || !pin.matches(Regex("[0-9a-f]{32}"))) null
                else ConnectionCode(host, port, key, pin)
            }
        } catch (_: Exception) {
            null
        }
    }
}
