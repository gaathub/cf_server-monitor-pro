const releases = 'https://github.com/gaathub/cf_server-monitor-pro/releases';
const quote = value => "'" + String(value).replaceAll("'", "'\"'\"'") + "'";

// 只读取项目正式 Release；一次安装锁定一份清单，避免发布切换时混用文件。
async function releaseText(url, limit) {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'CFMonitor-Installer' }, cache: 'no-store',
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error('Release 下载失败：HTTP ' + response.status);
  const text = await response.text();
  if (new TextEncoder().encode(text).length > limit) throw new Error('Release 文件超出大小限制');
  return text;
}

export async function latestRelease() {
  const manifest = JSON.parse(await releaseText(releases + '/latest/download/manifest.json', 32768));
  if (manifest.format !== 1 || !/^[a-f0-9]{40}$/.test(manifest.version)
      || manifest.base_url !== releases + '/download/agent-' + manifest.version) {
    throw new Error('最新 Release 清单不兼容，请发布配套安装文件');
  }
  for (const arch of ['amd64', 'arm64']) {
    const file = manifest.files?.[arch];
    if (file?.name !== 'cfmonitor-linux-' + arch || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error('Release 架构产物清单无效');
  }
  if (manifest.installer?.name !== 'install.sh' || !/^[a-f0-9]{64}$/.test(manifest.installer.sha256)) {
    throw new Error('最新 Release 缺少配套安装脚本，请先完成正式发布');
  }
  return manifest;
}

export async function releaseInstaller(manifest) {
  const script = await releaseText(manifest.base_url + '/' + manifest.installer.name, 1 << 20);
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(script))), b => b.toString(16).padStart(2, '0')).join('');
  if (digest !== manifest.installer.sha256) throw new Error('Release 安装脚本摘要不匹配，已停止执行');
  return script;
}

export async function installCommand(origin, config, action = 'install') {
  if (new URL(origin).protocol !== 'https:') return '正式安装必须从证书有效的 HTTPS 管理页面复制命令。';
  const bytes = new TextEncoder().encode(JSON.stringify(config));
  const compressed = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
  const input = btoa(Array.from(compressed, b => String.fromCharCode(b)).join(''));
  // 执行时选择最新正式版；响应头摘要来自同一份已验证的 Release 清单。
  return 'sh -c ' + quote('set -eu; umask 077; d=$(mktemp -d); trap \'rm -rf "$d"\' EXIT HUP INT TERM; '
    + 'printf \'╭─ CF Monitor 探针维护 ─────────────────╮\\n  正在获取并验证最新正式版安装脚本…\\n\'; '
    + 'if ! curl --fail --silent --show-error --location --proto \'=https\' --proto-redir \'=https\' --tlsv1.2 --connect-timeout 10 --max-time 60 '
    + quote(origin + '/install.sh') + ' -D "$d/headers" -o "$d/install.sh"; then printf \'  × 最新 Release 暂不可用，请稍后重试或检查后台发布状态。\\n\' >&2; exit 1; fi; '
    + 'digest=$(awk \'tolower($1)=="x-cfmonitor-sha256:" {gsub("\\r", "", $2); digest=$2} END {print digest}\' "$d/headers"); '
    + 'case "$digest" in \'\'|*[!0-9a-f]*) printf \'  × 安装脚本摘要无效，已停止执行。\\n\' >&2; exit 1;; esac; '
    + 'if [ "${#digest}" -ne 64 ] || ! printf \'%s  %s\\n\' "$digest" "$d/install.sh" | sha256sum -c - >/dev/null 2>&1; then printf \'  × 安装脚本校验失败，已停止执行。\\n\' >&2; exit 1; fi; '
    + 'if ! printf %s ' + quote(input) + ' | base64 -d | gzip -d > "$d/config.json"; then printf \'  × 节点配置解码失败，已停止执行。\\n\' >&2; exit 1; fi; '
    + 'printf \'  ✓ 校验通过，开始安装最新正式版；安装期间终端可能重连。\\n\'; '
    + 'sh "$d/install.sh"' + (action === 'uninstall' ? ' --uninstall' : '') + ' < "$d/config.json"');
}
