# Proxiable tunnel protocol (v1)

One TLS connection per phone. The phone dials the server's tunnel port
(default `7000`), the server multiplexes many proxied TCP connections
("streams") over it.

## Connection code

```
base64( "<host>:<port>|<deviceKey>|<certPin>" )
```

* `host:port` — tunnel address of the server (IPv6 hosts are written as `[addr]:port`).
* `deviceKey` — 16 random characters identifying the device instance.
* `certPin` — first 16 bytes (32 hex chars) of SHA-256 over the DER of the
  server's TLS certificate. The phone accepts **only** this certificate,
  so a self-signed certificate is safe and no CA is needed.

## Frame

```
+--------+-------------+-------------+-----------------+
| type   | stream id   | length      | payload         |
| u8     | u32 BE      | u16 BE      | length bytes    |
+--------+-------------+-------------+-----------------+
```

Max payload of a `DATA` frame is 16384 bytes. Unknown frame types must be ignored.

| Type | Name       | Direction       | Stream | Payload |
|------|------------|-----------------|--------|---------|
| 0x01 | HELLO      | phone → server  | 0      | JSON `{key, v, app, mode, device:{manufacturer, model, android}}` — must be the first frame |
| 0x02 | HELLO_OK   | server → phone  | 0      | JSON `{name, mode, v}` |
| 0x03 | HELLO_FAIL | server → phone  | 0      | UTF‑8 reason (`unknown key`, `device disabled`); server closes |
| 0x04 | PING       | both            | 0      | opaque (server sends 8‑byte timestamp every 15 s) |
| 0x05 | PONG       | both            | 0      | echo of PING payload |
| 0x06 | STATUS     | phone → server  | 0      | JSON `{net, carrier, signal, battery, charging, mode, conns}` |
| 0x07 | CONTROL    | server → phone  | 0      | JSON `{cmd: "set_mode", mode}` / `{cmd: "reconnect"}` / `{cmd: "refresh_status"}` |
| 0x10 | OPEN       | server → phone  | id     | UTF‑8 `host:port` (`[v6]:port`); the phone resolves DNS itself |
| 0x11 | OPEN_OK    | phone → server  | id     | — |
| 0x12 | OPEN_FAIL  | phone → server  | id     | UTF‑8 error |
| 0x13 | DATA       | both            | id     | bytes |
| 0x14 | FIN        | both            | id     | — sender will send no more data (half close) |
| 0x15 | RST        | both            | id     | — abort stream immediately |
| 0x16 | WINDOW     | both            | id     | u32 BE: bytes the receiver has consumed |

## Flow control

Each side may have at most **512 KiB** of unacknowledged `DATA` in flight per
stream. The receiver returns credit with `WINDOW` frames after it has written
the data on to its destination (batched, typically every 32 KiB). A stream is
finished when both sides sent `FIN`, or when either side sent `RST`.

## Liveness

The server pings every 15 s and drops a phone that has been silent for 60 s.
The phone treats 70 s without any frame as a dead connection and reconnects
with exponential backoff (1 s … 30 s).
