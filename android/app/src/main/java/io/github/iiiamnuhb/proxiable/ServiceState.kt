package io.github.iiiamnuhb.proxiable

/** Live state of [ProxyService], read by the UI. */
object ServiceState {
    enum class Phase { STOPPED, WAITING_NETWORK, CONNECTING, CONNECTED, RETRYING, ERROR }

    @Volatile var phase: Phase = Phase.STOPPED
    @Volatile var error: String? = null
    @Volatile var deviceName: String? = null
    @Volatile var server: String? = null
    @Volatile var network: String? = null
    @Volatile var connectedSince: Long = 0
    @Volatile var retryAt: Long = 0
    @Volatile var connections: Int = 0
    @Volatile var bytesIn: Long = 0
    @Volatile var bytesOut: Long = 0
}
