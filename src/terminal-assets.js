// 固定 npm 版本，与 Worker 一起分发，避免终端初始化依赖第三方 CDN 的 TLS/网络。
import terminal from '../node_modules/@xterm/xterm/lib/xterm.js';
import css from '../node_modules/@xterm/xterm/css/xterm.css';
import fit from '../node_modules/@xterm/addon-fit/lib/addon-fit.js';
import links from '../node_modules/@xterm/addon-web-links/lib/addon-web-links.js';
import search from '../node_modules/@xterm/addon-search/lib/addon-search.js';
import unicode from '../node_modules/@xterm/addon-unicode11/lib/addon-unicode11.js';
import license from '../node_modules/@xterm/xterm/LICENSE';

const assets = new Map([
  ['xterm-6.0.0.js', terminal], ['xterm-6.0.0.css', css],
  ['fit-0.11.0.js', fit], ['links-0.12.0.js', links],
  ['search-0.16.0.js', search], ['unicode11-0.9.0.js', unicode], ['LICENSE.txt', license],
]);

export function terminalAssetResponse(path) {
  const name = path.slice('/terminal-assets/'.length);
  if (!assets.has(name)) return new Response('资源不存在', { status: 404 });
  return new Response(assets.get(name), { headers: {
    'Content-Type': name.endsWith('.js') ? 'text/javascript; charset=UTF-8' : name.endsWith('.css') ? 'text/css; charset=UTF-8' : 'text/plain; charset=UTF-8',
    'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff',
  } });
}
