from __future__ import annotations

import asyncio
import logging
from typing import TYPE_CHECKING

from websockets.exceptions import ConnectionClosed, InvalidStatusCode

from .protocol import decode, encode
from .connection import Heartbeat, connect
from .pty_session import PtySession

if TYPE_CHECKING:
    from .main import Agent

log = logging.getLogger("cfmon-term.stream")


class StreamSession:
    """One PTY + one stream WebSocket. The PTY survives short network drops."""

    def __init__(self, agent: "Agent", session_id: str, cols: int, rows: int):
        self.agent = agent
        self.session_id = session_id
        self.cols = cols
        self.rows = rows
        self.closed = False
        self.running = False
        self.pty: PtySession | None = None

    def start_pty(self) -> None:
        """Start the PTY synchronously so failures can be reported to the server immediately."""
        pty = PtySession(
            self.session_id,
            cols=self.cols,
            rows=self.rows,
            shell_argv=self.agent.config.shell_argv,
        )
        try:
            pty.start()
        except Exception:
            pty.close()
            raise
        self.pty = pty

    async def run(self) -> None:
        self.running = True
        config = self.agent.config
        pty = self.pty
        if pty is None:
            raise RuntimeError("会话启动前尚未创建 PTY")

        backoff = 1.0
        loop = asyncio.get_running_loop()
        deadline = loop.time() + 300
        try:
            while not self.closed and not self.agent.stopping:
                remaining = deadline - loop.time()
                if remaining <= 0:
                    log.info("会话 %s：断线保留期结束，回收 PTY", self.session_id[:8])
                    break
                try:
                    async with connect(config, f"/api/term/stream?session={self.session_id}", self.agent.instance, min(10, remaining)) as ws:
                        log.info("会话 %s：终端流已连接", self.session_id[:8])
                        backoff = 1.0
                        try:
                            await self._pump(ws, pty)
                        finally:
                            # 保留期从本次断线开始，不能沿用建立连接前的旧期限。
                            deadline = loop.time() + 300
                except InvalidStatusCode as exc:
                    log.info("会话 %s：终端流被拒绝（HTTP %s）", self.session_id[:8], exc.status_code)
                    if exc.status_code in (401, 403, 404, 410):
                        self.closed = True
                        break
                except (ConnectionClosed, OSError, asyncio.TimeoutError) as exc:
                    log.info("会话 %s：终端流断开：%s", self.session_id[:8], exc)
                except Exception as exc:
                    log.warning("会话 %s：终端流异常：%s", self.session_id[:8], exc)

                if self.closed or self.agent.stopping:
                    break
                await asyncio.sleep(max(0, min(backoff, deadline - loop.time())))
                backoff = min(10.0, backoff * 1.7)
        finally:
            self.closed = True
            await asyncio.to_thread(pty.close)
            if self.agent.sessions.get(self.session_id) is self:
                self.agent.sessions.pop(self.session_id, None)
                self.agent.tasks.pop(self.session_id, None)
            log.info("会话 %s：已关闭", self.session_id[:8])

    async def _pump(self, ws, pty: PtySession) -> None:
        heartbeat = Heartbeat(ws)
        recv_task = asyncio.create_task(self._recv(ws, pty, heartbeat))
        send_task = asyncio.create_task(pty.pump(ws.send))
        heartbeat_task = asyncio.create_task(heartbeat.run())
        try:
            done, pending = await asyncio.wait(
                {recv_task, send_task, heartbeat_task},
                return_when=asyncio.FIRST_COMPLETED,
            )
            for task in pending:
                task.cancel()
            for task in done:
                try:
                    task.result()
                except (asyncio.CancelledError, ConnectionClosed):
                    pass
                except Exception as exc:
                    log.warning("会话 %s：转发任务异常：%s", self.session_id[:8], exc)
                    if task is not heartbeat_task:
                        self.closed = True
            if send_task in done and not send_task.cancelled() and send_task.exception() is None:
                # PTY EOF 才是终态；网络异常保留 PTY 等待重连。
                self.closed = True
            if self.closed:
                try:
                    await ws.send(encode({"type": "terminate"}))
                except Exception:
                    pass
        finally:
            for task in (recv_task, send_task, heartbeat_task):
                task.cancel()
            await asyncio.gather(recv_task, send_task, heartbeat_task, return_exceptions=True)

    async def _recv(self, ws, pty: PtySession, heartbeat: Heartbeat) -> None:
        async for message in ws:
            heartbeat.touch()
            if isinstance(message, str):
                data = decode(message)
                if not data:
                    continue
                kind = data.get("type")
                if kind == "resize":
                    pty.resize(int(data.get("cols") or 80), int(data.get("rows") or 24))
                elif kind == "terminate":
                    self.closed = True
                    return
                elif kind == "ping":
                    try:
                        await ws.send(encode({"type": "pong"}))
                    except Exception:
                        return
                continue
            if isinstance(message, (bytes, bytearray)):
                try:
                    await pty.write(bytes(message))
                except OSError as exc:
                    self.closed = True
                    log.warning("会话 %s：PTY 写入失败，errno=%s", self.session_id[:8], exc.errno)
                    await ws.send(encode({"type": "terminate", "reason": "pty_write_failed"}))
                    return

    def close(self) -> None:
        self.closed = True
