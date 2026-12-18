"""Tiny throttling HTTP proxy for the intro diagnostic (Dec 2026, never merged).
Shared downstream bandwidth (all connections together, like one weak phone line) plus a fixed
one-way delay on every chunk in both directions. CONNECT tunnels (https) and plain http
(hosts ending in -local.vercel.app are sent to 127.0.0.1 so a local copy of the site goes through the same line).
usage: throttle_proxy.py PORT KBPS RTT_MS"""
import asyncio, sys, time
PORT, KBPS, RTT = int(sys.argv[1]), float(sys.argv[2]), float(sys.argv[3])
RATE = KBPS * 1000 / 8.0            # bytes per second, shared
HALF = RTT / 2000.0                 # seconds one way
class Bucket:
    def __init__(s): s.next_free = time.monotonic(); s.lock = asyncio.Lock()
    async def take(s, n):
        async with s.lock:
            now = time.monotonic(); start = max(now, s.next_free); s.next_free = start + n / RATE
            wait = s.next_free - now
        if wait > 0: await asyncio.sleep(wait)
B = Bucket()
async def pipe(reader, writer, down):
    q = asyncio.Queue()
    async def rd():
        try:
            while True:
                d = await reader.read(8192)
                await q.put((time.monotonic() + HALF, d))
                if not d: return
        except Exception: await q.put((0, b""))
    async def wr():
        try:
            while True:
                t, d = await q.get()
                w = t - time.monotonic()
                if w > 0: await asyncio.sleep(w)
                if not d: break
                if down:
                    for i in range(0, len(d), 2048):
                        c = d[i:i+2048]; await B.take(len(c)); writer.write(c); await writer.drain()
                else:
                    writer.write(d); await writer.drain()
        except Exception: pass
        try: writer.close()
        except Exception: pass
    await asyncio.gather(rd(), wr())
async def handle(cr, cw):
    try:
        head = await cr.readuntil(b"\r\n\r\n")
    except Exception:
        cw.close(); return
    line = head.split(b"\r\n", 1)[0].decode("latin1"); meth, target, ver = line.split(" ", 2)
    await asyncio.sleep(RTT / 1000.0)   # connection setup round trip
    try:
        if meth == "CONNECT":
            host, port = target.rsplit(":", 1)
            ur, uw = await asyncio.open_connection(host, int(port))
            cw.write(b"HTTP/1.1 200 Connection established\r\n\r\n"); await cw.drain()
        else:
            rest = target.split("://", 1)[1]; hp, _, path = rest.partition("/"); path = "/" + path
            host, _, port = hp.partition(":"); port = int(port or 80)
            if host.endswith("-local.vercel.app"): host = "127.0.0.1"
            hdrs = [h for h in head.split(b"\r\n")[1:] if h and not h.lower().startswith((b"proxy-connection", b"connection", b"keep-alive"))]
            ur, uw = await asyncio.open_connection(host, port)
            uw.write(f"{meth} {path} HTTP/1.1\r\n".encode() + b"\r\n".join(hdrs) + b"\r\nConnection: close\r\n\r\n"); await uw.drain()
    except Exception:
        cw.close(); return
    await asyncio.gather(pipe(cr, uw, False), pipe(ur, cw, True))
async def main():
    s = await asyncio.start_server(handle, "127.0.0.1", PORT, limit=1 << 20)
    async with s: await s.serve_forever()
asyncio.run(main())
