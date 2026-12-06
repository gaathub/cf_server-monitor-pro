// UI 验证专用样本；只允许写入 wrangler.preview.toml 的本地数据库。
import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';

// 直接在本机运行时检查依赖并保留结果；自动化调用显式传入 --non-interactive。
try {
  if (!existsSync('node_modules/wrangler/bin/wrangler.js')) {
    console.log('正在安装本地预览依赖…');
    const setup = spawnSync(process.platform === 'win32' ? 'cmd.exe' : 'pnpm', process.platform === 'win32' ? ['/d', '/s', '/c', 'pnpm install --frozen-lockfile'] : ['install', '--frozen-lockfile'], { stdio: 'inherit' });
    if (setup.status !== 0) throw new Error('依赖安装失败，请安装 pnpm 后重试。');
  }
  const sqlValue = value => "'" + String(value).replaceAll("'", "''") + "'";
  const source = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  const baseSchema = source.match(/CREATE TABLE IF NOT EXISTS servers \([\s\S]*?\n\s*\)/)[0];
  const extraColumns = [...source.match(/const newCols = \{([\s\S]*?)\};/)[1].matchAll(/(\w+): "([^"]+)"/g)];
  const sql = ['DROP TABLE IF EXISTS servers;', baseSchema + ';'];
  for (const [, name, def] of extraColumns) if (!baseSchema.includes(name + ' ')) sql.push(`ALTER TABLE servers ADD COLUMN ${name} ${def};`);
  sql.push('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY,value TEXT);');
  const settings = {cached_nodes_data:readFileSync(new URL('../nodes.json',import.meta.url),'utf8'),site_title:'服务器监控',admin_title:'节点管理',terminal_enabled:'true',offline_threshold:'3600',seed_nodes:'localhost',tg_notify:'false',theme:'theme1'};
  for (const [key,value] of Object.entries(settings)) sql.push(`INSERT OR REPLACE INTO settings VALUES (${sqlValue(key)},${sqlValue(value)});`);
  const nodes = [['hk-edge','香港 · 边缘网关','HK','生产环境',23],['sg-api','新加坡 · API 服务','SG','生产环境',48],['us-db','洛杉矶 · 数据库','US','生产环境',88],['jp-build','东京 · 构建节点','JP','开发环境',12],['de-backup','法兰克福 · 备份服务','DE','开发环境',5],['offline','新加坡 · 备用节点','SG','开发环境',0]];
  for (const [id,name,country,group,cpu] of nodes) {
    const history = {time:Array.from({length:24},(_,i)=>`12:${String(i*2).padStart(2,'0')}`)};
    for (const key of ['cpu','ram','proc','net_in','net_out','tcp','udp','ping_ct','ping_cu','ping_cm','ping_bd']) history[key] = Array.from({length:24},(_,i)=>Math.round((key.startsWith('net')?1800000: key.startsWith('ping')?60:cpu) * (1+Math.sin(i*.7)*.25)));
    const data={id,name,country,server_group:group,cpu,ram:46,disk:31,ram_used:3770,ram_total:8192,disk_used:31744,disk_total:102400,net_rx:132350000000,net_tx:84250000000,net_in_speed:1843200,net_out_speed:724000,os:'Ubuntu 24.04',arch:'x86_64',cpu_info:'AMD EPYC · 4 vCPU',uptime:'36 days',virt:'KVM',load_avg:'0.42 / 0.38 / 0.29',boot_time:'2026-11-01',processes:122,tcp_conn:54,udp_conn:12,agent_os:'debian',price:'8USD/月',expire_date:'2027-06-30',bandwidth:'1 Gbps',traffic_limit:'2 TB/月',ip_v4:'1',ip_v6:'1',ping_ct:'68',ping_cu:'73',ping_cm:id==='us-db'?'0':'89',ping_bd:'42',last_updated:Date.now()-(id==='offline'?86400000:1000),history:JSON.stringify(history)};
    sql.push(`INSERT INTO servers (${Object.keys(data).join(',')}) VALUES (${Object.values(data).map(sqlValue).join(',')});`);
  }
  mkdirSync('artifacts',{recursive:true});
  writeFileSync('artifacts/preview-seed.sql',sql.join('\n'));
  const result=spawnSync(process.execPath,['node_modules/wrangler/bin/wrangler.js','d1','execute','ui-preview','--local','--config','wrangler.preview.toml','--file','artifacts/preview-seed.sql'],{stdio:'inherit'});
  if (result.status !== 0) throw new Error('本地测试数据初始化失败。');
  console.log('本地测试数据已准备完成。');
} catch (error) {
  console.error('初始化失败：' + error.message);
  process.exitCode = 1;
} finally {
  if (!process.argv.includes('--non-interactive')) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    await prompt.question('程序执行完毕，请按回车键退出…');
    prompt.close();
  }
}
