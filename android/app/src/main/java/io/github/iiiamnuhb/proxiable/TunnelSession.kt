package io.github.iiiamnuhb.proxiable

import android.util.Log
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.DataInputStream
import java.io.IOException
import java.net.Socket
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.X509TrustManager

/** Thrown when the server refuses us (unknown key, disabled device, wrong certificate). */
class RejectedException(message: String, val fatal: Boolean) : IOException(message)

/**
 * One connection to the Proxiable server. [run] blocks until the connection ends.
 * The server sends OPEN frames; for each we dial the target through [route]
 * and relay bytes both ways with per-stream flow control.
 */
class TunnelSession(
    private val code: ConnectionCode,
    val route: Route,
    private val hello: JSONObject,
    private val listener: Listener,
) {
    interface Listener {
        fun onConnected(session: TunnelSession, deviceName: String, mode: String?)
        fun onControl(session: TunnelSession, cmd: JSONObject)
    }

    private val tag = "ProxiableTunnel"
    private val outQueue = LinkedBlockingQueue<ByteArray>()
    private val streams = ConcurrentHashMap<Int, Stream>()
    private val pool: ExecutorService = Executors.newCachedThreadPool()
    @Volatile private var socket: Socket? = null
    @Volatile var closed = false
        private set
    @Volatile var closeReason: String? = null
        private set

    val bytesIn = AtomicLong()
    val bytesOut = AtomicLong()
    val activeStreams: Int get() = streams.size
    val totalStreams = AtomicInteger()

    fun run() {
        try {
            val raw = route.connect(code.host, code.port, 15000)
            val ssl = sslContext(code.pin).socketFactory.createSocket(raw, code.host, code.port, true) as SSLSocket
            socket = ssl
            if (closed) throw IOException("closed")
            ssl.tcpNoDelay = true
            ssl.keepAlive = true
            ssl.soTimeout = 15000
            ssl.startHandshake()
            ssl.soTimeout = 70000 // server pings every 15 s

            val writer = Thread({ writeLoop(ssl) }, "proxiable-writer")
            writer.isDaemon = true
            writer.start()
            send(Proto.frame(Proto.HELLO, 0, hello.toString().toByteArray()))
            readLoop(DataInputStream(BufferedInputStream(ssl.inputStream, 65536)))
        } catch (e: Exception) {
            if (!closed) closeReason = e.message ?: e.javaClass.simpleName
            if (e is RejectedException) { close(e.message); throw e }
            if (generateSequence<Throwable>(e) { it.cause }.any { it.message?.contains("pin mismatch") == true }) {
                close("certificate"); throw RejectedException("certificate pin mismatch", true)
            }
            close(closeReason)
            throw e
        } finally {
            close(closeReason ?: "closed")
        }
    }

    fun send(frame: ByteArray) {
        if (!closed) outQueue.put(frame)
    }

    fun sendJson(type: Int, obj: JSONObject) = send(Proto.frame(type, 0, obj.toString().toByteArray()))

    fun close(reason: String?) {
        if (closed) return
        closed = true
        if (closeReason == null) closeReason = reason
        outQueue.put(POISON)
        try { socket?.close() } catch (_: Exception) {}
        for (s in streams.values) s.close()
        streams.clear()
        pool.shutdownNow()
    }

    private fun writeLoop(sock: Socket) {
        try {
            val out = BufferedOutputStream(sock.outputStream, 65536)
            while (!closed) {
                val f = outQueue.take()
                if (f === POISON) break
                out.write(f)
                if (outQueue.isEmpty()) out.flush()
            }
        } catch (e: Exception) {
            close("write: ${e.message}")
        }
    }

    private fun readLoop(input: DataInputStream) {
        val header = ByteArray(Proto.HEADER)
        while (!closed) {
            input.readFully(header)
            val type = header[0].toInt() and 0xff
            val id = ((header[1].toInt() and 0xff) shl 24) or ((header[2].toInt() and 0xff) shl 16) or
                ((header[3].toInt() and 0xff) shl 8) or (header[4].toInt() and 0xff)
            val len = ((header[5].toInt() and 0xff) shl 8) or (header[6].toInt() and 0xff)
            val payload = ByteArray(len)
            if (len > 0) input.readFully(payload)
            onFrame(type, id, payload)
        }
    }

    private fun onFrame(type: Int, id: Int, p: ByteArray) {
        when (type) {
            Proto.HELLO_OK -> {
                val j = JSONObject(String(p))
                listener.onConnected(this, j.optString("name"), j.optString("mode").ifEmpty { null })
            }
            Proto.HELLO_FAIL -> {
                val reason = String(p)
                throw RejectedException(reason, fatal = reason == "unknown key")
            }
            Proto.PING -> send(Proto.frame(Proto.PONG, id, p))
            Proto.CONTROL -> try { listener.onControl(this, JSONObject(String(p))) } catch (e: Exception) {
                Log.w(tag, "bad control", e)
            }
            Proto.OPEN -> {
                val s = Stream(id)
                streams[id] = s
                totalStreams.incrementAndGet()
                try { pool.execute { s.open(String(p)) } } catch (_: Exception) { s.close() }
            }
            Proto.DATA -> {
                val s = streams[id]
                if (s != null) { bytesIn.addAndGet(p.size.toLong()); s.onData(p) }
                else send(Proto.frame(Proto.RST, id))
            }
            Proto.FIN -> streams[id]?.onFin()
            Proto.RST -> streams[id]?.onReset()
            Proto.WINDOW -> if (p.size == 4) {
                val n = ((p[0].toInt() and 0xff) shl 24) or ((p[1].toInt() and 0xff) shl 16) or
                    ((p[2].toInt() and 0xff) shl 8) or (p[3].toInt() and 0xff)
                streams[id]?.onWindow(n)
            }
            else -> {} // ignore unknown frames (forward compatibility)
        }
    }

    /** One proxied TCP connection. */
    private inner class Stream(val id: Int) {
        private val lock = Object()
        private var sendWindow = Proto.INITIAL_WINDOW
        private val incoming = LinkedBlockingQueue<ByteArray>()
        @Volatile private var target: Socket? = null
        @Volatile private var localFin = false
        @Volatile private var remoteFin = false
        @Volatile private var done = false

        fun open(spec: String) {
            val idx = spec.lastIndexOf(':')
            val host = spec.substring(0, idx).removePrefix("[").removeSuffix("]")
            val port = spec.substring(idx + 1).toIntOrNull() ?: 0
            val sock = try {
                route.connect(host, port, 15000)
            } catch (e: Exception) {
                streams.remove(id)
                done = true
                send(Proto.frame(Proto.OPEN_FAIL, id, (e.message ?: e.javaClass.simpleName).toByteArray()))
                return
            }
            if (done) { try { sock.close() } catch (_: Exception) {}; return }
            sock.tcpNoDelay = true
            target = sock
            send(Proto.frame(Proto.OPEN_OK, id))
            try { pool.execute { writeToTarget(sock) } } catch (_: Exception) { close(); return }
            readFromTarget(sock)
        }

        private fun readFromTarget(sock: Socket) {
            val buf = ByteArray(Proto.MAX_PAYLOAD)
            try {
                val input = sock.getInputStream()
                while (!done) {
                    val n = input.read(buf)
                    if (n < 0) break
                    var off = 0
                    while (off < n) {
                        val chunk = acquireWindow(n - off)
                        if (chunk <= 0) return
                        send(Proto.frame(Proto.DATA, id, buf, off, chunk))
                        bytesOut.addAndGet(chunk.toLong())
                        off += chunk
                    }
                }
                if (!done) {
                    localFin = true
                    send(Proto.frame(Proto.FIN, id))
                    maybeFinish()
                }
            } catch (_: Exception) {
                reset()
            }
        }

        private fun writeToTarget(sock: Socket) {
            var credit = 0
            try {
                val out = sock.getOutputStream()
                while (true) {
                    val chunk = incoming.take()
                    if (chunk === CLOSE_MARK) return
                    if (chunk === EOF_MARK) {
                        try { sock.shutdownOutput() } catch (_: Exception) {}
                        maybeFinish()
                        return
                    }
                    out.write(chunk)
                    credit += chunk.size
                    if (credit >= Proto.CREDIT_BATCH || incoming.isEmpty()) {
                        if (credit > 0) send(Proto.frame(Proto.WINDOW, id, Proto.u32(credit)))
                        credit = 0
                    }
                }
            } catch (_: Exception) {
                reset()
            }
        }

        private fun acquireWindow(want: Int): Int {
            synchronized(lock) {
                while (sendWindow <= 0 && !done) lock.wait()
                if (done) return 0
                val n = minOf(want, sendWindow, Proto.MAX_PAYLOAD)
                sendWindow -= n
                return n
            }
        }

        fun onData(p: ByteArray) { if (!remoteFin) incoming.put(p) }
        fun onFin() { if (!remoteFin) { remoteFin = true; incoming.put(EOF_MARK) } }
        fun onReset() { close() }
        fun onWindow(n: Int) { synchronized(lock) { sendWindow += n; lock.notifyAll() } }

        private fun maybeFinish() { if (localFin && remoteFin) close() }

        fun reset() {
            if (done) return
            send(Proto.frame(Proto.RST, id))
            close()
        }

        fun close() {
            if (done && target == null) return
            done = true
            streams.remove(id)
            synchronized(lock) { lock.notifyAll() }
            incoming.put(CLOSE_MARK)
            try { target?.close() } catch (_: Exception) {}
            target = null
        }
    }

    companion object {
        private val POISON = ByteArray(0)
        private val EOF_MARK = ByteArray(0)
        private val CLOSE_MARK = ByteArray(0)

        /** TLS context that trusts exactly the server certificate whose SHA-256 starts with [pin]. */
        fun sslContext(pin: String): SSLContext {
            val tm = object : X509TrustManager {
                override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) =
                    throw CertificateException("client mode only")

                override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                    val cert = chain?.firstOrNull() ?: throw CertificateException("no certificate")
                    val digest = MessageDigest.getInstance("SHA-256").digest(cert.encoded)
                    val hex = digest.take(16).joinToString("") { "%02x".format(it) }
                    if (hex != pin) throw CertificateException("certificate pin mismatch")
                }

                override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
            }
            return SSLContext.getInstance("TLS").apply { init(null, arrayOf(tm), SecureRandom()) }
        }
    }
}
