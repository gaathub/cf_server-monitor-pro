import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, copyFile, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/binary-install.js', import.meta.url), 'utf8').replaceAll('export ', '');
const releases = 'https://github.com/gaathub/cf_server-monitor-pro/releases';
const version = 'a'.repeat(40);
const script = '#!/bin/sh\nprintf "配套安装脚本\\n"\n';
const digest = text => createHash('sha256').update(text).digest('hex');
const bash = process.platform === 'win32' ? 'E:/Git/bin/bash.exe' : '/bin/sh';
function manifest(commit = version) {
  return { format: 1, version: commit, base_url: releases + '/download/agent-' + commit,
    files: Object.fromEntries(['amd64', 'arm64'].map(arch => [arch, { name: 'cfmonitor-linux-' + arch, sha256: 'b'.repeat(64) }])),
    installer: { name: 'install.sh', sha256: digest(script) } };
}

function harness(fetcher = async () => Response.json(manifest())) {
  const context = vm.createContext({ URL, crypto, TextEncoder, Uint8Array, btoa, Blob, CompressionStream, Response, AbortSignal, fetch: fetcher });
  vm.runInContext(source + '\nglobalThis.api = { latestRelease, releaseInstaller, installCommand };', context);
  return context.api;
}

test('始终读取最新正式 Release，不依赖后台固定版本；一次安装锁定配套文件', async () => {
  let current = manifest();
  const urls = [];
  const api = harness(async (url, options) => {
    urls.push(url);
    assert.equal(options.cache, 'no-store');
    return url.endsWith('manifest.json') ? Response.json(current) : new Response(script);
  });
  const selected = await api.latestRelease();
  current = manifest('c'.repeat(40));
  assert.equal(await api.releaseInstaller(selected), script);
  assert.equal(urls[0], releases + '/latest/download/manifest.json');
  assert.equal(urls[1], manifest().base_url + '/install.sh');
  assert.equal((await api.latestRelease()).version, current.version);
});

test('旧格式、不可信下载地址、缺架构或缺配套脚本均拒绝安装', async () => {
  for (const change of [m => delete m.format, m => m.version = 'latest', m => m.base_url = 'http://downloads.example/' + version,
    m => m.base_url += '/other', m => m.files.arm64.sha256 = 'bad', m => delete m.files.amd64,
    m => delete m.installer, m => m.installer.name = '../other.sh']) {
    const m = manifest(); change(m);
    await assert.rejects(harness(async () => Response.json(m)).latestRelease());
  }
});

test('下载失败、异常JSON、超大文件和脚本摘要错误均停止', async () => {
  await assert.rejects(harness(async () => new Response('', { status: 404 })).latestRelease(), /404/);
  await assert.rejects(harness(async () => new Response('bad-json')).latestRelease());
  await assert.rejects(harness(async () => new Response('x'.repeat(32769))).latestRelease(), /大小/);
  await assert.rejects(harness(async () => new Response(script + 'changed')).releaseInstaller(manifest()), /摘要/);
});

test('后台先下载并验证安装脚本；下载和摘要失败不能继续执行', async () => {
  const { installCommand } = harness();
  const command = await installCommand('https://monitor.example', { node_id: 'example', secret: 'test-only' });
  assert.match(command, /sha256sum -c -/);
  assert.match(command, /--proto-redir/);
  assert.match(command, /gzip -d/);
  assert.match(command, /CF Monitor 探针维护/);
  assert.match(command, /最新 Release 暂不可用/);
  assert.match(command, /x-cfmonitor-sha256/);
  assert.match(command, /节点配置解码失败/);
  assert.doesNotMatch(command, /curl[^;]+\|\s*(?:ba)?sh/);
  assert.doesNotMatch(command, /--insecure|curl -k|http:\/\//);
  assert.doesNotMatch(command, /version=|[a-f0-9]{40}/);
  const result = spawnSync(bash, ['-n'], { input: command, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(await installCommand('http://monitor.example', {}), /必须/);
  assert.match(await installCommand('https://monitor.example', {}, 'uninstall'), /--uninstall/);
});

test('实际执行无版本命令：只有下载与摘要成功才启动脚本，并保留配置和卸载参数', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cfmonitor-command-'));
  const path = process.platform === 'win32' ? directory.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, drive) => '/' + drive.toLowerCase()) : directory;
  // Git Bash 启动时会前置系统 PATH，替身路径必须在启动后设置。
  const shellPrefix = "export PATH='" + path.replaceAll("'", "'\"'\"'") + "':\"$PATH\"; ";
  // 只替换网络下载工具，实际执行生产生成的 Shell 命令和系统校验工具。
  await writeFile(join(directory, 'curl'), '#!/bin/sh\n'
    + 'while [ "$#" -gt 0 ]; do case "$1" in -D) shift; headers=$1;; -o) shift; output=$1;; esac; shift; done\n'
    + '[ "${CFMON_TEST_FAIL:-}" != 1 ] || exit 22\n'
    + 'printf "HTTP/1.1 200 OK\\r\\nX-CFMonitor-SHA256: %s\\r\\n\\r\\n" "$CFMON_TEST_SHA" > "$headers"\n'
    + 'printf %s "$CFMON_TEST_SCRIPT" | base64 -d > "$output"\n', { mode: 0o755 });
  const body = '#!/bin/sh\nprintf "INSTALLER_STARTED %s\\n" "${1:-install}"\ncat\n';
  const config = { node_id: 'node', secret: "测试'口令$()" };
  const api = harness();
  const command = await api.installCommand('https://monitor.example', config);
  for (const scenario of [
    { sha: digest(body), success: true },
    { sha: 'a'.repeat(64), success: false },
    { sha: 'bad-value', success: false },
    { sha: '', success: false },
    { sha: digest(body), fail: '1', success: false },
  ]) {
    const result = spawnSync(bash, ['-c', shellPrefix + command], { encoding: 'utf8', env: {
      ...process.env, CFMON_TEST_SCRIPT: Buffer.from(body).toString('base64'),
      CFMON_TEST_SHA: scenario.sha, CFMON_TEST_FAIL: scenario.fail || '',
    } });
    assert.equal(result.status === 0, scenario.success, result.stderr);
    if (scenario.success) {
      assert.ok(result.stdout.includes('INSTALLER_STARTED install'));
      assert.ok(result.stdout.includes(JSON.stringify(config)));
    } else {
      assert.doesNotMatch(result.stdout, /INSTALLER_STARTED/);
      assert.doesNotMatch(result.stdout + result.stderr, /测试.*口令/);
    }
  }
  const uninstall = spawnSync(bash, ['-c', shellPrefix + await api.installCommand('https://monitor.example', {}, 'uninstall')], {
    encoding: 'utf8', env: { ...process.env,
      CFMON_TEST_SCRIPT: Buffer.from(body).toString('base64'), CFMON_TEST_SHA: digest(body) },
  });
  assert.equal(uninstall.status, 0, uninstall.stderr);
  assert.match(uninstall.stdout, /INSTALLER_STARTED --uninstall/);
});

test('实际打包器生成同版本脚本、二进制和摘要清单，Shell语法正确', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cfmonitor-package-'));
  for (const path of ['scripts', 'agent-go', 'artifacts']) await mkdir(join(directory, path));
  await copyFile(new URL('../scripts/build-agent.mjs', import.meta.url), join(directory, 'scripts/build-agent.mjs'));
  await copyFile(new URL('../agent-go/install.sh', import.meta.url), join(directory, 'agent-go/install.sh'));
  for (const [arch, machine] of [['amd64', 62], ['arm64', 183]]) {
    const binary = Buffer.alloc(64);
    binary.write('7f454c46', 0, 'hex'); binary.writeUInt16LE(machine, 18);
    await writeFile(join(directory, 'artifacts/cfmonitor-linux-' + arch), binary);
  }
  const packed = spawnSync(process.execPath, [join(directory, 'scripts/build-agent.mjs')], {
    env: { ...process.env, AGENT_VERSION: version, AGENT_BASE_URL: manifest().base_url }, encoding: 'utf8',
  });
  assert.equal(packed.status, 0, packed.stderr);
  const packaged = JSON.parse(await readFile(join(directory, 'artifacts/manifest.json'), 'utf8'));
  const installer = await readFile(join(directory, 'artifacts/install.sh'), 'utf8');
  assert.equal(packaged.format, 1);
  assert.equal(packaged.installer.sha256, digest(installer));
  assert.match(installer, new RegExp("CFMON_RELEASE_VERSION='" + version + "'"));
  for (const arch of ['amd64', 'arm64']) {
    assert.equal(packaged.files[arch].sha256, digest(await readFile(join(directory, 'artifacts/cfmonitor-linux-' + arch))));
    assert.ok(installer.includes(packaged.files[arch].sha256));
  }
  assert.doesNotMatch(installer, /@(VERSION|URL_|SHA_)/);
  assert.match(installer, /health --role probe/);
  assert.match(installer, /health --role terminal/);
  assert.match(installer, /快捷菜单：运行 starmt/);
  const sums = await readFile(join(directory, 'artifacts/SHA256SUMS'), 'utf8');
  assert.ok(sums.includes(packaged.installer.sha256 + '  install.sh'));
  const result = spawnSync(bash, ['-n'], { input: installer, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});
