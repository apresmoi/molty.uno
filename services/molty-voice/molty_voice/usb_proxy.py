"""Local USB-C WebSocket proxy for Molty (ws://10.13.37.2:<port> -> wss://<relay>).

When Molty is plugged into the host over USB-C (USB-NCM 10.13.37.1/24, host 10.13.37.2),
it dials this proxy instead of opening a TLS socket over Wi-Fi: 0% packet loss, sub-ms
local hop, and ~30 KB of internal DRAM saved on the ESP32-S3. Falls back to Wi-Fi
automatically when unplugged or when this proxy is not running.
"""

from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager

from websockets.asyncio.client import connect as ws_connect
from websockets.asyncio.server import serve as ws_serve
from websockets.exceptions import ConnectionClosed

log = logging.getLogger("molty_voice.usb_proxy")


def _relay_ws_base(relay_http: str) -> str:
    u = relay_http.rstrip("/")
    if u.startswith("https://"):
        return "wss://" + u[len("https://") :]
    if u.startswith("http://"):
        return "ws://" + u[len("http://") :]
    return u


async def _pipe(src, dst) -> None:
    async for msg in src:
        await dst.send(msg)


async def _handle(dev_ws, relay_ws_base: str) -> None:
    path = getattr(dev_ws.request, "path", "") if getattr(dev_ws, "request", None) else ""
    if not path.startswith("/v1/device"):
        await dev_ws.close(1008, "invalid path")
        return
    upstream = relay_ws_base + path
    log.info("usb-proxy: device connected (%s) -> %s", dev_ws.remote_address, upstream)
    try:
        async with ws_connect(upstream, max_size=2**20, ping_interval=20, ping_timeout=40) as up_ws:
            t1 = asyncio.create_task(_pipe(dev_ws, up_ws))
            t2 = asyncio.create_task(_pipe(up_ws, dev_ws))
            done, pending = await asyncio.wait({t1, t2}, return_when=asyncio.FIRST_COMPLETED)
            for t in pending:
                t.cancel()
            for t in done:
                exc = t.exception()
                if exc and not isinstance(exc, (ConnectionClosed, asyncio.CancelledError)):
                    log.warning("usb-proxy: pipe error: %s", exc)
    except ConnectionClosed:
        pass
    except Exception as e:  # noqa: BLE001
        log.warning("usb-proxy: upstream failed: %s: %s", type(e).__name__, e)
    finally:
        log.info("usb-proxy: device disconnected")


@asynccontextmanager
async def run_usb_proxy(relay_http: str, port: int = 8788, host: str = "0.0.0.0"):
    base = _relay_ws_base(relay_http)
    server = await ws_serve(lambda ws: _handle(ws, base), host, port, max_size=2**20, reuse_address=True)
    log.info("usb-proxy: listening on ws://%s:%d -> %s", host, port, base)
    try:
        yield server
    finally:
        server.close()
        await server.wait_closed()
