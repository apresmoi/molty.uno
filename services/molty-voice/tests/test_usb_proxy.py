from __future__ import annotations

import asyncio

import pytest
from websockets.asyncio.client import connect as ws_connect
from websockets.asyncio.server import serve as ws_serve
from websockets.exceptions import ConnectionClosed

from molty_voice.usb_proxy import run_usb_proxy


def test_usb_proxy_forwards_text_and_binary_and_rejects_bad_path():
    async def go():
        seen_paths: list[str] = []

        async def upstream(ws):
            seen_paths.append(ws.request.path)
            async for msg in ws:
                if isinstance(msg, bytes):
                    await ws.send(msg + b"!")
                else:
                    await ws.send("echo:" + msg)

        async with ws_serve(upstream, "127.0.0.1", 0) as up_srv:
            up_port = up_srv.sockets[0].getsockname()[1]
            async with run_usb_proxy(f"http://127.0.0.1:{up_port}", port=0, host="127.0.0.1") as px_srv:
                px_port = px_srv.sockets[0].getsockname()[1]

                async with ws_connect(f"ws://127.0.0.1:{px_port}/v1/device?id=molty-test123456") as dev:
                    await dev.send("hello")
                    assert await dev.recv() == "echo:hello"
                    await dev.send(b"\x01\x02\x03")
                    assert await dev.recv() == b"\x01\x02\x03!"

                assert seen_paths == ["/v1/device?id=molty-test123456"]

                async with ws_connect(f"ws://127.0.0.1:{px_port}/v1/other") as bad:
                    with pytest.raises(ConnectionClosed) as exc:
                        await bad.recv()
                    assert exc.value.code == 1008

    asyncio.run(go())
