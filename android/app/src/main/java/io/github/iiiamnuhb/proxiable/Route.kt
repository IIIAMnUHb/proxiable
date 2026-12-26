package io.github.iiiamnuhb.proxiable

import android.net.Network
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket

/**
 * Where sockets go out. With a [Network] every socket and every DNS lookup is
 * bound to that network (e.g. mobile data even while Wi-Fi is connected).
 */
class Route(val network: Network?) {

    fun resolve(host: String): Array<InetAddress> =
        network?.getAllByName(host) ?: InetAddress.getAllByName(host)

    /** Connects to host:port trying every resolved address in order. */
    fun connect(host: String, port: Int, timeoutMs: Int): Socket {
        val addrs = resolve(host)
        var last: Exception? = null
        for (addr in addrs) {
            val s = network?.socketFactory?.createSocket() ?: Socket()
            try {
                s.connect(InetSocketAddress(addr, port), timeoutMs)
                return s
            } catch (e: Exception) {
                last = e
                try { s.close() } catch (_: Exception) {}
            }
        }
        throw last ?: java.net.UnknownHostException(host)
    }
}
