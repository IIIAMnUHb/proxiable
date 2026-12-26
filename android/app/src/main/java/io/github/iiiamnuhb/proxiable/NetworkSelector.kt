package io.github.iiiamnuhb.proxiable

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest

/**
 * Keeps track of the network that traffic must use:
 *  - MOBILE: requests cellular data (kept up even if Wi-Fi is connected),
 *  - WIFI:   requests Wi-Fi only,
 *  - AUTO:   follows the system default network.
 * [onChange] fires whenever the selected network appears, disappears or changes.
 */
class NetworkSelector(ctx: Context, private val onChange: () -> Unit) {
    private val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
    private val lock = Object()
    private var callback: ConnectivityManager.NetworkCallback? = null
    @Volatile var current: Network? = null
        private set
    @Volatile var mode: NetMode = NetMode.AUTO
        private set

    fun start(mode: NetMode) {
        stop()
        this.mode = mode
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                val changed = synchronized(lock) {
                    val c = current != network
                    current = network
                    lock.notifyAll()
                    c
                }
                if (changed) onChange()
            }

            override fun onLost(network: Network) {
                val changed = synchronized(lock) {
                    if (current == network) { current = null; true } else false
                }
                if (changed) onChange()
            }
        }
        callback = cb
        when (mode) {
            NetMode.AUTO -> cm.registerDefaultNetworkCallback(cb)
            NetMode.MOBILE, NetMode.WIFI -> {
                val req = NetworkRequest.Builder()
                    .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    .addTransportType(
                        if (mode == NetMode.MOBILE) NetworkCapabilities.TRANSPORT_CELLULAR
                        else NetworkCapabilities.TRANSPORT_WIFI
                    )
                    .build()
                cm.requestNetwork(req, cb)
            }
        }
    }

    fun stop() {
        callback?.let { try { cm.unregisterNetworkCallback(it) } catch (_: Exception) {} }
        callback = null
        synchronized(lock) { current = null; lock.notifyAll() }
    }

    /** Blocks until the selected network is available (or [timeoutMs] passes). */
    fun await(timeoutMs: Long): Network? {
        val deadline = System.currentTimeMillis() + timeoutMs
        synchronized(lock) {
            while (current == null) {
                val left = deadline - System.currentTimeMillis()
                if (left <= 0) return null
                try { lock.wait(left) } catch (_: InterruptedException) { return current }
            }
            return current
        }
    }

    /** Wakes up a thread blocked in [await]. */
    fun interrupt() = synchronized(lock) { lock.notifyAll() }

    fun describe(network: Network?): String? {
        val caps = network?.let { cm.getNetworkCapabilities(it) } ?: return null
        return when {
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> "vpn"
            else -> "other"
        }
    }
}
