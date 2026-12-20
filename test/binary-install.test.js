import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';

// 读取生产用模板，只有 Wrangler 的 Text 模块导入由测试替代。
const source = readFileSync(new URL('../src/binary-install.js', import.meta.url), 'utf8')
  .replace(/^import .*;\r?\n/, '').replaceAll('export ', '');
const context = vm.createContext({
  installer: readFileSync(new URL('../agent-go/install.sh', import.meta.url), 'utf8'),
  URL, crypto, TextEncoder, Uint8Array, btoa, Blob, CompressionStream, Response,
});
vm.runInContext(source + '\nglobalThis.api = { binaryManifest, installScript, installCommand };', context);
const { binaryManifest, installScript, installCommand } = context.api;
const version = 'a'.repeat(40);
function manifest() {
  return { version, base_url: 'https://downloads.example/agent-' + version,
    files: Object.fromEntries(['amd64', 'arm64'].map(arch => [arch, { name: 'cfmonitor-linux-' + arch, sha256: 'b'.repeat(64) }])) };
}

test('下载源必须显式配置固定提交、双架构摘要和验证证书的HTTPS，不自动切换线上', () => {
  assert.equal(binaryManifest({}), null);
  assert.equal(binaryManifest({ AGENT_BINARY_MANIFEST: JSON.stringify(manifest()) }).version, version);
  for (const change of [m => m.version = 'latest', m => m.base_url = 'http://downloads.example/' + version,
    m => m.base_url = 'https://downloads.example/latest', m => m.files.arm64.sha256 = 'bad']) {
    const m = manifest(); change(m);
    assert.throws(() => binaryManifest({ AGENT_BINARY_MANIFEST: JSON.stringify(m) }));
  }
});

test('后台先下载并验证安装脚本；下载和摘要失败不能继续执行', async () => {
  const command = await installCommand('https://monitor.example', manifest(), { node_id: 'example', secret: 'test-only' });
  assert.match(command, /sha256sum -c -/);
  assert.match(command, /--proto-redir/);
  assert.match(command, /gzip -d/);
  assert.match(command, /CF Monitor 探针维护/);
  assert.match(command, /从已认证后台重新复制命令/);
  assert.match(command, /节点配置解码失败/);
  assert.doesNotMatch(command, /curl[^;]+\|\s*(?:ba)?sh/);
  assert.doesNotMatch(command, /--insecure|curl -k|http:\/\//);
  const bash = process.platform === 'win32' ? 'E:/Git/bin/bash.exe' : '/bin/sh';
  const result = spawnSync(bash, ['-n'], { input: command, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(await installCommand('http://monitor.example', manifest(), {}), /必须/);
  assert.match(await installCommand('https://monitor.example', null, {}), /尚未/);
});

test('生成脚本没有遗留占位符，Shell语法正确，包含双服务回滚和实际握手验收', () => {
  const script = installScript(manifest());
  assert.doesNotMatch(script, /@(VERSION|URL_|SHA_)/);
  assert.doesNotMatch(script, /pip install|python3 -m|nodejs|InsecureSkipVerify/);
  assert.match(script, /health --role probe/);
  assert.match(script, /health --role terminal/);
  assert.match(script, /快捷菜单：运行 starmt/);
  assert.match(script, /安装日志：\$LOG/);
  assert.match(script, /CF Monitor 探针管理/);
  assert.match(script, /升级探针（后台运行）/);
  assert.match(script, /查看最近日志/);
  const bash = process.platform === 'win32' ? 'E:/Git/bin/bash.exe' : '/bin/sh';
  const result = spawnSync(bash, ['-n'], { input: script, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});
