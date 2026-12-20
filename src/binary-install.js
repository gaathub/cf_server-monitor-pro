import installer from '../agent-go/install.sh';

const quote = value => "'" + String(value).replaceAll("'", "'\"'\"'") + "'";
const sha256 = async text => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), b => b.toString(16).padStart(2, '0')).join('');

export function binaryManifest(env) {
  // 未验收不填写此服务端配置，不自动追逐 latest，也不在 Actions 中发布正式下载。
  if (!env.AGENT_BINARY_MANIFEST) return null;
  const manifest = JSON.parse(env.AGENT_BINARY_MANIFEST);
  if (!/^[a-f0-9]{40}$/.test(manifest.version)) throw new Error('二进制版本必须是完整提交号');
  const base = new URL(manifest.base_url);
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash
      || !base.pathname.split('/').includes('agent-' + manifest.version)) throw new Error('下载目录必须是包含 agent- 前缀固定提交号的 HTTPS Release 地址');
  for (const arch of ['amd64', 'arm64']) {
    const file = manifest.files?.[arch];
    if (file?.name !== 'cfmonitor-linux-' + arch || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error('架构产物清单无效');
  }
  return manifest;
}

export function installScript(manifest) {
  const values = { VERSION: manifest.version };
  for (const arch of ['amd64', 'arm64']) {
    values['URL_' + arch.toUpperCase()] = manifest.base_url.replace(/\/$/, '') + '/' + manifest.files[arch].name;
    values['SHA_' + arch.toUpperCase()] = manifest.files[arch].sha256;
  }
  return installer.replace(/@(VERSION|URL_AMD64|SHA_AMD64|URL_ARM64|SHA_ARM64)@/g, (_, key) => quote(values[key]));
}

export async function installCommand(origin, manifest, config, action = 'install') {
  if (!manifest) return '二进制下载版本尚未验收发布；请先完成测试并配置固定版本清单，当前线上节点不会自动升级。';
  if (new URL(origin).protocol !== 'https:') return '正式安装必须从证书有效的 HTTPS 管理页面复制命令。';
  const digest = await sha256(installScript(manifest));
  const bytes = new TextEncoder().encode(JSON.stringify(config));
  const compressed = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
  const input = btoa(Array.from(compressed, b => String.fromCharCode(b)).join(''));
  const url = origin + '/install.sh?version=' + manifest.version;
  // 分步提示并先校验脚本、配置；任何下载或校验失败都不会执行安装器。
  return 'sh -c ' + quote('set -eu; umask 077; d=$(mktemp -d); trap \'rm -rf "$d"\' EXIT HUP INT TERM; '
    + 'printf \'╭─ CF Monitor 探针维护 ─────────────────╮\\n  正在获取并验证固定版本安装脚本…\\n\'; '
    + 'if ! curl --fail --silent --show-error --location --proto \'=https\' --proto-redir \'=https\' --tlsv1.2 --connect-timeout 10 --max-time 60 '
    + quote(url) + ' -o "$d/install.sh" 2>"$d/download.err"; then printf \'  × 安装脚本下载失败。请检查网络；若遇到版本冲突，请从已认证后台重新复制命令。\\n\' >&2; exit 1; fi; '
    + 'if ! printf \'%s  %s\\n\' ' + quote(digest) + ' "$d/install.sh" | sha256sum -c - >/dev/null 2>&1; then printf \'  × 安装脚本校验失败，已停止执行。\\n\' >&2; exit 1; fi; '
    + 'if ! printf %s ' + quote(input) + ' | base64 -d | gzip -d > "$d/config.json"; then printf \'  × 节点配置解码失败，已停止执行。\\n\' >&2; exit 1; fi; '
    + 'printf \'  ✓ 校验通过，开始安装；安装期间终端可能重连。\\n\'; '
    + 'sh "$d/install.sh"' + (action === 'uninstall' ? ' --uninstall' : '') + ' < "$d/config.json"');
}
