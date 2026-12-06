"""在开发机模拟 Linux 接口，验证真实 Agent 的转发和清理逻辑。"""

import asyncio
import errno
import json
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "packaging/wheels/websockets-12.0-py3-none-any.whl"))
if sys.platform == "win32":
    # 仅测试替身；生产 Agent 仍要求 Linux，不能据此认定已验证真实 PTY。
    for name in ("fcntl", "pty", "termios"):
        sys.modules[name] = Mock()

from websockets.exceptions import InvalidStatusCode

from cfmon_term import connection, pty_session, stream
from cfmon_term.config import Config
from cfmon_term.control import ControlConnection
from cfmon_term.main import Agent


class PtyTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.pty = pty_session.PtySession("session")
        self.pty.fd = 42

    async def test_write_completes_partial_writes_and_interrupts(self):
        with patch.object(pty_session.os, "write", side_effect=[2, InterruptedError(), 3]) as write:
            await self.pty.write(b"hello")
        self.assertEqual([bytes(call.args[1]) for call in write.call_args_list], [b"hello", b"llo", b"llo"])

    async def test_eagain_waits_and_unregisters_writer(self):
        loop = asyncio.get_running_loop()
        with patch.object(loop, "add_writer", side_effect=lambda _fd, callback: loop.call_soon(callback)), \
                patch.object(loop, "remove_writer") as remove, \
                patch.object(pty_session.os, "write", side_effect=[BlockingIOError(), 3]):
            await self.pty.write(b"abc")
        remove.assert_called_once_with(42)

    async def test_cancelled_write_unregisters_writer(self):
        loop = asyncio.get_running_loop()
        with patch.object(loop, "add_writer"), patch.object(loop, "remove_writer") as remove, \
                patch.object(pty_session.os, "write", side_effect=BlockingIOError()):
            task = asyncio.create_task(self.pty.write(b"abc"))
            await asyncio.sleep(0)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        remove.assert_called_once_with(42)

    async def test_fatal_write_is_reported(self):
        with patch.object(pty_session.os, "write", side_effect=OSError(errno.EIO, "模拟致命错误")):
            with self.assertRaises(OSError):
                await self.pty.write(b"abc")

    async def test_read_retries_eagain_and_finishes_on_eof(self):
        loop = asyncio.get_running_loop()
        send = AsyncMock()
        with patch.object(loop, "add_reader", side_effect=lambda _fd, callback: loop.call_soon(callback)), \
                patch.object(loop, "remove_reader") as remove, \
                patch.object(pty_session.os, "read", side_effect=[BlockingIOError(), b"hello", b""]):
            await self.pty.pump(send)
        send.assert_awaited_once_with(b"hello")
        self.assertEqual(remove.call_count, 3)

    async def test_read_eio_is_normal_eof(self):
        loop = asyncio.get_running_loop()
        with patch.object(loop, "add_reader", side_effect=lambda _fd, callback: loop.call_soon(callback)), \
                patch.object(loop, "remove_reader") as remove, \
                patch.object(pty_session.os, "read", side_effect=OSError(errno.EIO, "模拟 shell 退出")):
            await self.pty.pump(AsyncMock())
        remove.assert_called_once_with(42)

    async def test_cancelled_read_unregisters_reader(self):
        loop = asyncio.get_running_loop()
        with patch.object(loop, "add_reader"), patch.object(loop, "remove_reader") as remove:
            task = asyncio.create_task(self.pty.pump(AsyncMock()))
            await asyncio.sleep(0)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        remove.assert_called_once_with(42)

    async def test_closed_pty_rejects_input(self):
        self.pty.closed = True
        with self.assertRaises(OSError):
            await self.pty.write(b"abc")


class HeartbeatTests(unittest.IsolatedAsyncioTestCase):
    async def test_shared_connection_uses_12_headers_and_timeouts(self):
        config = Config("https://monitor.example", "node", "token")
        with patch.object(connection.websockets, "connect") as connect:
            connection.connect(config, "/stream", "instance", 7)
        self.assertEqual(connect.call_args.args, ("wss://monitor.example/stream",))
        options = connect.call_args.kwargs
        self.assertEqual(options["extra_headers"]["X-Agent-Instance"], "instance")
        self.assertEqual((options["open_timeout"], options["ping_interval"], options["ping_timeout"]), (7, 20, 20))

    async def test_silent_connection_pings_then_closes(self):
        now = [0]
        ws = SimpleNamespace(send=AsyncMock(), close=AsyncMock())

        async def sleep(seconds):
            now[0] += seconds

        with patch.object(connection.asyncio, "get_running_loop", return_value=SimpleNamespace(time=lambda: now[0])), \
                patch.object(connection.asyncio, "sleep", side_effect=sleep):
            await connection.Heartbeat(ws).run()
        self.assertEqual(ws.send.await_count, 3)
        self.assertTrue(all(json.loads(call.args[0])["type"] == "ping" for call in ws.send.call_args_list))
        ws.close.assert_awaited_once_with(code=1011, reason="heartbeat_timeout")

    async def test_incoming_messages_refresh_heartbeat(self):
        now = [0]
        heartbeat = None
        ws = SimpleNamespace(send=AsyncMock(), close=AsyncMock())

        async def sleep(seconds):
            now[0] += seconds

        async def send(_message):
            heartbeat.touch()
            if now[0] >= 120:
                raise asyncio.CancelledError()

        ws.send.side_effect = send
        with patch.object(connection.asyncio, "get_running_loop", return_value=SimpleNamespace(time=lambda: now[0])), \
                patch.object(connection.asyncio, "sleep", side_effect=sleep):
            heartbeat = connection.Heartbeat(ws)
            with self.assertRaises(asyncio.CancelledError):
                await heartbeat.run()
        self.assertEqual(ws.send.await_count, 6)
        ws.close.assert_not_awaited()


class MessageSocket:
    def __init__(self, messages):
        self.messages = messages
        self.send = AsyncMock()

    def __aiter__(self):
        async def messages():
            for message in self.messages:
                yield message
        return messages()


class StreamTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.agent = Agent(Config("https://monitor.example", "node", "token", "/bin/sh"))
        self.session = stream.StreamSession(self.agent, "session", 80, 24)
        self.pty = Mock()
        self.session.pty = self.pty
        self.agent.sessions["session"] = self.session

    async def test_permanent_rejections_release_pty(self):
        for status in (401, 403, 404, 410):
            with self.subTest(status=status):
                self.session.closed = False
                self.agent.sessions["session"] = self.session
                context = Mock()
                context.__aenter__ = AsyncMock(side_effect=InvalidStatusCode(status, {}))
                context.__aexit__ = AsyncMock(return_value=False)
                with patch.object(stream, "connect", return_value=context) as connect:
                    await self.session.run()
                connect.assert_called_once()
                self.assertNotIn("session", self.agent.sessions)
        self.assertEqual(self.pty.close.call_count, 4)

    async def test_transient_failures_stop_after_five_minutes(self):
        now = [0]
        attempts = []

        async def sleep(seconds):
            now[0] += seconds

        def connect(*_args):
            attempts.append(now[0])
            raise OSError("模拟网络不可达")

        with patch.object(stream.asyncio, "get_running_loop", return_value=SimpleNamespace(time=lambda: now[0])), \
                patch.object(stream.asyncio, "sleep", side_effect=sleep), \
                patch.object(stream.asyncio, "to_thread", new=AsyncMock()), \
                patch.object(stream, "connect", side_effect=connect):
            await self.session.run()
        self.assertGreater(len(attempts), 5)
        self.assertLessEqual(max(attempts), 300)
        self.assertEqual(now[0], 300)
        self.assertTrue(self.session.closed)

    async def test_long_connection_gets_full_recovery_period(self):
        now = [0]
        attempts = []
        context = Mock()
        context.__aenter__ = AsyncMock(return_value=Mock())
        context.__aexit__ = AsyncMock(return_value=False)

        async def pump(_ws, _pty):
            now[0] = 3600
            raise OSError("模拟已连接一小时后断网")

        async def sleep(seconds):
            now[0] += seconds

        def connect(*_args):
            attempts.append(now[0])
            if len(attempts) == 1:
                return context
            raise OSError("模拟网络不可达")

        with patch.object(stream.asyncio, "get_running_loop", return_value=SimpleNamespace(time=lambda: now[0])), \
                patch.object(stream.asyncio, "sleep", side_effect=sleep), \
                patch.object(stream.asyncio, "to_thread", new=AsyncMock()), \
                patch.object(self.session, "_pump", side_effect=pump), \
                patch.object(stream, "connect", side_effect=connect):
            await self.session.run()
        self.assertGreater(len(attempts), 2)
        self.assertEqual(now[0], 3900)

    async def test_input_is_awaited_and_controls_refresh_heartbeat(self):
        ws = MessageSocket([b"abc", '{"type":"resize","cols":100,"rows":30}', '{"type":"ping"}'])
        heartbeat = Mock()
        self.pty.write = AsyncMock()
        await self.session._recv(ws, self.pty, heartbeat)
        self.pty.write.assert_awaited_once_with(b"abc")
        self.pty.resize.assert_called_once_with(100, 30)
        self.assertEqual(heartbeat.touch.call_count, 3)
        self.assertEqual(json.loads(ws.send.call_args.args[0]), {"type": "pong"})

    async def test_fatal_input_notifies_server_and_ends_session(self):
        ws = MessageSocket([b"abc"])
        self.pty.write = AsyncMock(side_effect=OSError(errno.EIO, "模拟写失败"))
        await self.session._recv(ws, self.pty, Mock())
        self.assertTrue(self.session.closed)
        self.assertEqual(json.loads(ws.send.call_args.args[0])["type"], "terminate")

    async def test_partial_pty_start_failure_closes_resources(self):
        with patch.object(stream, "PtySession") as factory:
            factory.return_value.start.side_effect = OSError("模拟启动失败")
            with self.assertRaises(OSError):
                self.session.start_pty()
            factory.return_value.close.assert_called_once()

    async def test_pty_eof_cancels_other_forwarding_tasks(self):
        cancelled = []

        async def wait(name):
            try:
                await asyncio.Future()
            finally:
                cancelled.append(name)

        self.pty.pump = AsyncMock()
        ws = SimpleNamespace(send=AsyncMock())

        async def recv(*_args):
            await wait("recv")

        async def beat():
            await wait("heartbeat")

        with patch.object(self.session, "_recv", side_effect=recv), \
                patch.object(stream, "Heartbeat") as heartbeat:
            heartbeat.return_value.run.side_effect = beat
            await self.session._pump(ws, self.pty)
        self.assertTrue(self.session.closed)
        self.assertCountEqual(cancelled, ["recv", "heartbeat"])


class AgentTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.agent = Agent(Config("https://monitor.example", "node", "token", "/bin/sh"))

    async def test_resume_requires_existing_pty_and_same_instance(self):
        self.assertEqual(self.agent.open_session("missing", 80, 24, resume=True), (False, "session_lost"))
        self.agent.sessions["existing"] = SimpleNamespace(closed=False)
        self.assertEqual(self.agent.open_session("existing", 80, 24, resume=True, expected_instance="previous"), (False, "session_lost"))
        self.assertEqual(self.agent.open_session("existing", 80, 24, resume=True, expected_instance=self.agent.instance), (True, ""))

    async def test_close_before_task_starts_still_releases_precreated_pty(self):
        with patch.object(stream, "PtySession") as factory:
            self.assertEqual(self.agent.open_session("session", 80, 24), (True, ""))
            task = self.agent.tasks["session"]
            self.agent.close_session("session")
            await task
            factory.return_value.close.assert_called_once()
        self.assertFalse(self.agent.sessions)
        self.assertFalse(self.agent.tasks)

    async def test_open_receipt_preserves_request_identity(self):
        ws = SimpleNamespace(send=AsyncMock())
        with patch.object(self.agent, "open_session", return_value=(False, "session_lost")) as open_session:
            await ControlConnection(self.agent)._handle(ws, json.dumps({
                "type": "term.open", "session_id": "session", "request_id": "request",
                "resume": True, "expected_instance": "instance",
            }))
        open_session.assert_called_once_with("session", 80, 24, resume=True, expected_instance="instance")
        receipt = json.loads(ws.send.call_args.args[0])
        self.assertEqual((receipt["request_id"], receipt["ok"], receipt["reason"]), ("request", False, "session_lost"))


if __name__ == "__main__":
    unittest.main()
