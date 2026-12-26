package io.github.iiiamnuhb.proxiable

/** Frame types and constants. Must match server/src/protocol.js and docs/PROTOCOL.md. */
object Proto {
    const val HELLO = 0x01
    const val HELLO_OK = 0x02
    const val HELLO_FAIL = 0x03
    const val PING = 0x04
    const val PONG = 0x05
    const val STATUS = 0x06
    const val CONTROL = 0x07
    const val OPEN = 0x10
    const val OPEN_OK = 0x11
    const val OPEN_FAIL = 0x12
    const val DATA = 0x13
    const val FIN = 0x14
    const val RST = 0x15
    const val WINDOW = 0x16

    const val VERSION = 1
    const val HEADER = 7
    const val MAX_PAYLOAD = 16384
    const val INITIAL_WINDOW = 512 * 1024
    const val CREDIT_BATCH = 32 * 1024

    fun frame(type: Int, id: Int, payload: ByteArray? = null, off: Int = 0, len: Int = payload?.size ?: 0): ByteArray {
        val out = ByteArray(HEADER + len)
        out[0] = type.toByte()
        out[1] = (id ushr 24).toByte()
        out[2] = (id ushr 16).toByte()
        out[3] = (id ushr 8).toByte()
        out[4] = id.toByte()
        out[5] = (len ushr 8).toByte()
        out[6] = len.toByte()
        if (len > 0) System.arraycopy(payload!!, off, out, HEADER, len)
        return out
    }

    fun u32(n: Int): ByteArray = byteArrayOf((n ushr 24).toByte(), (n ushr 16).toByte(), (n ushr 8).toByte(), n.toByte())
}
