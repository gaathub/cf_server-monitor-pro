from __future__ import annotations

import asyncio
import logging
import os
import platform
import socket
from typing import TYPE_CHECKING

from websockets.exceptions import ConnectionClosed, InvalidStatusCode

from . import __version__
from .connection import Heartbeat, connect
from .protocol import decode, encode

if TYPE_CHECKING:
    from .main import Agent

log = logging.getLogger("cfmon-term.control")


class ControlConnection:
    """Persistent control channel: term.open / term.kill / heartbeat."""

    def __init__(self, agent: "Agent"):
        self.agent = agent

    async def run(self) -> None:
        config = self.agent.config
        backoff = 1.0
        while not self.agent.stopping:
            try:
                async with connect(config, "/api/term/agent", self.agent.instance) as ws:
                    heartbeat = Heartbeat(ws)
                    backoff = 1.0
                    await ws.send(encode({
                        "type": "ready",
                        "node_id": config.node_id,
                        "version": __version__,
                        "os": platform.system().lower(),
                        "arch": platform.machine(),
                        "host": socket.gethostname(),
                        "pid": os.getpid(),
                        "instance": self.agent.instance,
                    }))
                    log.info("控制连接已建立：节点 %s，进程 %s，实例 %s", config.node_id[:8], os.getpid(), self.agent.instance[:8])
                    hb = asyncio.create_task(heartbeat.run())
                    try:
                        async for message in ws:
                            heartbeat.touch()
                            if isinstance(message, str):
                                await self._handle(ws, message)
                    finally:
                        hb.cancel()
                        await asyncio.gather(hb, return_exceptions=True)
            except InvalidStatusCode as exc:
                log.warning("控制连接被拒绝（HTTP %s），请检查节点凭据或服务状态", exc.status_code)
            except (ConnectionClosed, OSError, asyncio.TimeoutError) as exc:
                log.info("控制连接已断开：%s", exc)
            except Exception as exc:
                log.warning("控制连接异常：%s", exc)

            if self.agent.stopping:
                break
            await asyncio.sleep(backoff)
            backoff = min(30.0, backoff * 1.8)

    async def _handle(self, ws, message: str) -> None:
        data = decode(message)
        if not data:
            return
        kind = data.get("type")
        if kind == "term.open":
            session_id = str(data.get("session_id") or "")
            if session_id:
                ok, reason = self.agent.open_session(
                    session_id,
                    int(data.get("cols") or 80),
                    int(data.get("rows") or 24),
                    resume=bool(data.get("resume")),
                    expected_instance=str(data.get("expected_instance") or ""),
                )
                try:
                    await ws.send(encode({
                        "type": "term.opened",
                        "session_id": session_id,
                        "ok": ok,
                        "reason": reason,
                        "request_id": data.get("request_id", ""),
                    }))
                except Exception:
                    pass
        elif kind == "term.kill":
            session_id = str(data.get("session_id") or "")
            if session_id:
                self.agent.close_session(session_id)
        elif kind == "ping":
            try:
                await ws.send(encode({"type": "pong"}))
            except Exception:
                pass
