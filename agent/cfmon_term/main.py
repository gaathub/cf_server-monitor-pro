from __future__ import annotations

import argparse
import asyncio
import logging
import signal
import socket
import sys
from uuid import uuid4

from . import __version__
from .config import load_config
from .control import ControlConnection
from .stream import StreamSession

log = logging.getLogger("cfmon-term")

# 服务端（Worker）按后台配置执行真正的会话上限（默认 5）；
# 这里只留一个很高的硬保护，避免异常情况下无限制 fork。
HARD_MAX_SESSIONS = 20


class Agent:
    def __init__(self, config):
        self.config = config
        self.sessions: dict[str, StreamSession] = {}
        self.tasks: dict[str, asyncio.Task] = {}
        self.stopping = False
        self._stop_event = asyncio.Event()
        self.instance = uuid4().hex

    def open_session(self, session_id: str, cols: int, rows: int, resume: bool = False, expected_instance: str = "") -> tuple[bool, str]:
        """Open one PTY session. Returns (ok, reason) so the server can tell the user why it failed."""
        if self.stopping:
            return False, "agent_stopping"
        if expected_instance and expected_instance != self.instance:
            return False, "session_lost"
        if session_id in self.sessions:
            if self.sessions[session_id].closed:
                return False, "session_lost"
            return True, ""
        if resume:
            return False, "session_lost"
        if len(self.sessions) >= HARD_MAX_SESSIONS:
            log.warning("会话数达到上限（%d），拒绝 %s", len(self.sessions), session_id[:8])
            return False, "agent_limit"
        session = StreamSession(self, session_id, cols, rows)
        # 先把 PTY 真正启动起来，失败能立刻回执给服务端，而不是让浏览器一直等输出。
        try:
            session.start_pty()
        except Exception as exc:
            log.warning("会话 %s：PTY 启动失败：%s", session_id[:8], exc)
            return False, "pty_start_failed"
        self.sessions[session_id] = session
        self.tasks[session_id] = asyncio.create_task(session.run(), name=f"term-{session_id[:8]}")
        log.info("会话 %s：正在启动 %sx%s", session_id[:8], cols, rows)
        return True, ""

    def close_session(self, session_id: str) -> None:
        session = self.sessions.get(session_id)
        if session:
            session.close()
        task = self.tasks.get(session_id)
        if task and session and session.running and task is not asyncio.current_task():
            task.cancel()

    async def run(self) -> None:
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGTERM, signal.SIGINT):
            try:
                loop.add_signal_handler(sig, self._stop_event.set)
            except (NotImplementedError, RuntimeError):
                pass

        # Linux 抽象 socket 随进程释放，避免服务与手工启动的 Agent 互相顶替。
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as lock:
            try:
                lock.bind("\0cfmon-term:" + self.config.node_id)
            except OSError as exc:
                raise RuntimeError("该节点已有终端 Agent 运行，请勿重复启动") from exc
            control_task = asyncio.create_task(ControlConnection(self).run(), name="control")
            stop_task = asyncio.create_task(self._stop_event.wait(), name="stop")
            try:
                done, _ = await asyncio.wait({control_task, stop_task}, return_when=asyncio.FIRST_COMPLETED)
                if control_task in done:
                    await control_task
                    raise RuntimeError("控制任务意外结束，退出以便服务管理器重新启动")
            finally:
                self.stopping = True
                log.info("正在退出，关闭 %d 个会话", len(self.sessions))
                tasks = list(self.tasks.values())
                for session_id in list(self.sessions):
                    self.close_session(session_id)
                control_task.cancel()
                stop_task.cancel()
                await asyncio.gather(control_task, stop_task, *tasks, return_exceptions=True)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="CF Server Monitor terminal agent (Linux)")
    parser.add_argument("--config", default=None, help="config.json path")
    parser.add_argument("--version", action="version", version=__version__)
    parser.add_argument("--debug", action="store_true")
    args = parser.parse_args(argv)

    logging.basicConfig(
        level=logging.DEBUG if args.debug else logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        stream=sys.stderr,
    )
    try:
        config = load_config(args.config)
    except Exception as exc:
        log.error("%s", exc)
        return 1

    agent = Agent(config)
    try:
        asyncio.run(agent.run())
    except KeyboardInterrupt:
        pass
    except Exception as exc:
        log.error("终端服务退出：%s", exc)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
