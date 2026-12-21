import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const version = process.env.AGENT_VERSION;
if (!/^[a-f0-9]{40}$/.test(version || '')) throw new Error('请提供完整提交号 AGENT_VERSION');
const baseUrl = process.env.AGENT_BASE_URL;
let releaseUrl;
try { releaseUrl = new URL(baseUrl); } catch { throw new Error('请提供 AGENT_BASE_URL 固定 HTTPS 下载目录'); }
if (releaseUrl.protocol !== 'https:' || releaseUrl.username || releaseUrl.password || releaseUrl.search || releaseUrl.hash
    || !releaseUrl.pathname.split('/').includes('agent-' + version)) throw new Error('AGENT_BASE_URL 必须是包含 agent- 前缀完整提交号的固定 HTTPS Release 目录');
const files = {};
for (const arch of ['amd64', 'arm64']) {
  const name = 'cfmonitor-linux-' + arch;
  const data = await readFile(new URL('../artifacts/' + name, import.meta.url));
  if (data.subarray(0, 4).toString('hex') !== '7f454c46') throw new Error('产物不是 Linux ELF：' + name);
  const machine = data.readUInt16LE(18);
  if (machine !== (arch === 'amd64' ? 62 : 183)) throw new Error('产物架构错误：' + name);
  files[arch] = { name, sha256: createHash('sha256').update(data).digest('hex'), bytes: data.length };
}
const directory = new URL('../artifacts/', import.meta.url);
// 脚本与二进制在构建时配套生成，Worker 不再把当前模板与旧版程序拼装。
const template = await readFile(new URL('../agent-go/install.sh', import.meta.url), 'utf8');
const values = { VERSION: version };
for (const arch of ['amd64', 'arm64']) {
  values['URL_' + arch.toUpperCase()] = baseUrl.replace(/\/$/, '') + '/' + files[arch].name;
  values['SHA_' + arch.toUpperCase()] = files[arch].sha256;
}
const script = template.replace(/@(VERSION|URL_AMD64|SHA_AMD64|URL_ARM64|SHA_ARM64)@/g,
  (_, key) => "'" + values[key].replaceAll("'", "'\"'\"'") + "'");
await writeFile(new URL('install.sh', directory), script);
const installer = { name: 'install.sh', sha256: createHash('sha256').update(script).digest('hex') };
await writeFile(new URL('manifest.json', directory), JSON.stringify({ format: 1, version, base_url: baseUrl.replace(/\/$/, ''), files, installer }, null, 2) + '\n');
await writeFile(new URL('SHA256SUMS', directory), [...Object.values(files), installer].map(f => f.sha256 + '  ' + f.name).join('\n') + '\n');
console.log('双架构程序、配套安装脚本、版本清单和 SHA256SUMS 已生成；尚未正式发布。');
