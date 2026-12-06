from __future__ import annotations

import asyncio
import errno
import fcntl
import os
import pty
import signal
import struct
import termios
import time
from typing import Awaitable, Callable, Optional


class PtySession:
    """One Linux PTY. Uses pty.fork() so the shell owns a controlling terminal."""

    def __init__(self, session_id: str, cols: int = 80, rows: int = 24, shell_argv: Optional[list[str]] = None):
        self.session_id = session_id
        self.cols = max(2, min(500, int(cols or 80)))
        self.rows = max(2, min(300, int(rows or 24)))
        self.shell_argv = shell_argv or ["/bin/sh"]
        self.pid: int = 0
        self.fd: int = -1
        self.closed = False

    def start(self) -> None:
        env = os.environ.copy()
        env.update({
            "TERM": "xterm-256color",
            "COLORTERM": "truecolor",
            "LANG": "C.UTF-8",
            "LC_ALL": "C.UTF-8",
        })
        pid, fd = pty.fork()
        if pid == 0:  # child
            try:
                os.execvpe(self.shell_argv[0], self.shell_argv, env)
            except Exception:
                os._exit(127)
        self.pid = pid
        self.fd = fd
        os.set_blocking(fd, False)
        self.resize(self.cols, self.rows)

    def resize(self, cols: int, rows: int) -> None:
        self.cols = max(2, min(500, int(cols or self.cols)))
        self.rows = max(2, min(300, int(rows or self.rows)))
        if self.fd < 0:
            return
        try:
            fcntl.ioctl(
                self.fd,
                termios.TIOCSWINSZ,
                struct.pack("HHHH", self.rows, self.cols, 0, 0),
            )
        except OSError:
            pass

    async def write(self, data: bytes) -> None:
        """补齐短写；缓冲区暂满时等待可写，不能把 EAGAIN 当作 PTY 退出。"""
        if self.closed or self.fd < 0:
            raise OSError(errno.EBADF, "终端已关闭")
        loop = asyncio.get_running_loop()
        fd = self.fd
        remaining = memoryview(data)
        while remaining:
            try:
                count = os.write(fd, remaining)
                if count <= 0:
                    raise OSError(errno.EIO, "终端写入失败")
                remaining = remaining[count:]
            except InterruptedError:
                continue
            except BlockingIOError:
                ready = loop.create_future()

                def writable() -> None:
                    if not ready.done():
                        ready.set_result(None)

                loop.add_writer(fd, writable)
                try:
                    await ready
                finally:
                    loop.remove_writer(fd)

    async def pump(self, send: Callable[[bytes], Awaitable[None]]) -> None:
        """Read PTY in 64KB chunks and await send for natural backpressure."""
        loop = asyncio.get_running_loop()
        if self.fd < 0:
            return
        fd = self.fd
        while not self.closed:
            ready = loop.create_future()

            def readable() -> None:
                if not ready.done():
                    ready.set_result(None)

            loop.add_reader(fd, readable)
            try:
                await ready
            finally:
                loop.remove_reader(fd)
            try:
                data = os.read(fd, 65536)
            except BlockingIOError:
                continue
            except OSError as exc:
                if exc.errno == errno.EIO:
                    return
                raise
            if not data:
                return
            await send(data)

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        if self.fd >= 0:
            try:
                os.close(self.fd)
            except OSError:
                pass
            self.fd = -1
        if self.pid > 0:
            try:
                os.killpg(self.pid, signal.SIGTERM)
            except OSError:
                pass
            deadline = time.time() + 5
            while time.time() < deadline:
                try:
                    done, _ = os.waitpid(self.pid, os.WNOHANG)
                    if done:
                        self.pid = 0
                        break
                except ChildProcessError:
                    self.pid = 0
                    break
                time.sleep(0.05)
            if self.pid > 0:
                try:
                    os.killpg(self.pid, signal.SIGKILL)
                except OSError:
                    pass
                try:
                    os.waitpid(self.pid, 0)
                except ChildProcessError:
                    pass
                self.pid = 0
