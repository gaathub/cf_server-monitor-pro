"""控制连接与终端流共用连接参数，依赖由安装器离线安装。"""

import asyncio
import logging

import websockets

from .protocol import encode

log = logging.getLogger("cfmon-term.connection")


def connect(config, path: str, instance: str, timeout: float = 10):
    return websockets.connect(
        config.ws_url(path),
        extra_headers={
            "X-Node-Id": config.node_id,
            "X-Node-Token": config.token,
            "X-Agent-Instance": instance,
        },
        ping_interval=20,
        ping_timeout=20,
        open_timeout=timeout,
        close_timeout=3,
        max_size=2 * 1024 * 1024,
        max_queue=16,
    )


class Heartbeat:
    """控制与数据连接都主动保活，不依赖浏览器在线或 PTY 有输出。"""

    def __init__(self, ws):
        self.ws = ws
        self.touch()

    def touch(self) -> None:
        self.last_message = asyncio.get_running_loop().time()

    async def run(self) -> None:
        try:
            while True:
                await asyncio.sleep(20)
                if asyncio.get_running_loop().time() - self.last_message > 60:
                    raise asyncio.TimeoutError("连接心跳超时")
                await self.ws.send(encode({"type": "ping"}))
        except Exception as exc:
            log.warning("心跳异常，关闭连接后重试：%s", exc)
            await self.ws.close(code=1011, reason="heartbeat_timeout")
