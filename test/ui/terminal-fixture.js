// 只有终端外部 Agent 用可控协议替身；页面、xterm 和其它 Worker 路由均实际运行。
export async function terminalFixture(page, extraOutput = '') {
  await page.route('**/api/term/session', route => route.fulfill({ json: { session_id: 'ui-session', ws_url: 'ws://127.0.0.1:8787/api/term/ws?fixture=1' } }));
  await page.route('**/api/term/close', route => route.fulfill({ json: { ok: true } }));
  await page.routeWebSocket('**/api/term/ws?fixture=1', ws => {
    let sent = false;
    ws.onMessage(message => {
      if (typeof message !== 'string') return;
      const data = JSON.parse(message);
      if (data.type === 'ping') ws.send(JSON.stringify({ type: 'pong', agent: true }));
      if (data.type === 'resume' && !sent) {
        sent = true;
        ws.send(JSON.stringify({ type: 'ready' }));
        const text = '\x1b[32mroot@hk-edge\x1b[0m:~# uname -a\r\nLinux hk-edge 6.8.0 x86_64 GNU/Linux\r\n\r\nroot@hk-edge:~# echo "中文输出可以复制"\r\n中文输出可以复制\r\nroot@hk-edge:~# ';
        const bytes = Buffer.from(text + extraOutput);
        const frame = Buffer.alloc(bytes.length + 4);
        frame.writeUInt32BE(1); bytes.copy(frame, 4); ws.send(frame);
      }
    });
  });
}
