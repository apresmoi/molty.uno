from __future__ import annotations

import asyncio
import json
from http import HTTPStatus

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
                    assert json.loads(await dev.recv()) == {
                        "t": "proxy.ready", "relay_url": f"ws://127.0.0.1:{up_port}"
                    }
                    await dev.send("hello")
                    assert await dev.recv() == "echo:hello"
                    await dev.send(b"\x01\x02\x03")
                    assert await dev.recv() == b"\x01\x02\x03!"

                assert seen_paths == ["/v1/device?id=molty-test123456"]

                async with ws_connect(f"ws://127.0.0.1:{px_port}/v1/other") as bad:
                    with pytest.raises(ConnectionClosed) as exc:
                        await bad.recv()
                    assert exc.value.rcvd.code == 1008

    asyncio.run(go())


def test_reports_upstream_before_hello_and_forwards_revocation():
    async def relay(ws):
        assert json.loads(await ws.recv()) == {"t": "hello"}
        await ws.close(4410, "forgotten")

    async def scenario():
        async with ws_serve(relay, "127.0.0.1", 0) as upstream:
            relay_url = f"ws://127.0.0.1:{upstream.sockets[0].getsockname()[1]}"
            async with run_usb_proxy(relay_url, port=0, host="127.0.0.1") as proxy:
                port = proxy.sockets[0].getsockname()[1]
                async with ws_connect(f"ws://127.0.0.1:{port}/v1/device?id=molty-k7m2q9xa4c") as board:
                    assert json.loads(await board.recv()) == {"t": "proxy.ready", "relay_url": relay_url}
                    await board.send('{"t":"hello"}')
                    with pytest.raises(ConnectionClosed) as closed:
                        await board.recv()
                    assert closed.value.rcvd.code == 4410

    asyncio.run(asyncio.wait_for(scenario(), 2))

def test_usb_proxy_rejects_relay_redirect():
    async def scenario():
        arrived = False

        async def destination(ws):
            nonlocal arrived
            arrived = True

        async with ws_serve(destination, "127.0.0.1", 0) as other:
            other_port = other.sockets[0].getsockname()[1]

            def redirect(ws, request):
                response = ws.respond(HTTPStatus.TEMPORARY_REDIRECT, "moved")
                response.headers["Location"] = f"ws://127.0.0.1:{other_port}{request.path}"
                return response

            async with ws_serve(destination, "127.0.0.1", 0, process_request=redirect) as relay:
                relay_url = f"ws://127.0.0.1:{relay.sockets[0].getsockname()[1]}"
                async with run_usb_proxy(relay_url, port=0, host="127.0.0.1") as proxy:
                    port = proxy.sockets[0].getsockname()[1]
                    async with ws_connect(f"ws://127.0.0.1:{port}/v1/device?id=molty-k7m2q9xa4c") as board:
                        with pytest.raises(ConnectionClosed):
                            await board.recv()
        assert not arrived

    asyncio.run(asyncio.wait_for(scenario(), 2))
