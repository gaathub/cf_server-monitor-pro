import test from 'node:test';
import assert from 'node:assert/strict';
import { trafficUpdate } from '../src/traffic.js';
const metrics = (rx, tx = rx, extra = {}) => ({ net_rx: String(rx), net_tx: String(tx), boot_id: 'boot1', ...extra });
const sample = n => ({ sample_id: 's' + n, sample_time: n });
function save(row, result) {
  return { ...row, net_rx: result.rx, net_tx: result.tx, last_rx: result.lastRx, last_tx: result.lastTx,
    monthly_rx: result.monthlyRx, monthly_tx: result.monthlyTx, traffic_state: result.state,
    traffic_revision: (row.traffic_revision || 0) + 1, last_updated: Date.now(), reset_month: result.resetMonth };
}

test('首次采样包含安装前本次开机全部计数；重复或迟到样本不重复累加', () => {
  let row = {};
  let result = trafficUpdate(row, metrics(900), sample(100), 'cycle1', false);
  assert.equal(result.rx, 900); assert.equal(result.monthlyRx, 900);
  row = save(row, result);
  assert.equal(trafficUpdate(row, metrics(900), sample(100), 'cycle1', false).duplicate, true);
  assert.equal(trafficUpdate(row, metrics(600), sample(99), 'cycle1', false).duplicate, true);
  result = trafficUpdate(row, metrics(1000), sample(101), 'cycle1', false);
  assert.equal(result.rx, 1000); assert.equal(result.monthlyRx, 1000);
});

test('迁移保留既有D1累计及本次新增，周期重置不清除历史总量', () => {
  const row = { net_rx: 200, net_tx: 200, monthly_rx: 1500, monthly_tx: 1500, last_rx: 200, last_tx: 200, reset_month: 'old' };
  const result = trafficUpdate(row, metrics(300), sample(1), 'new', true);
  assert.equal(result.rx, 1600); assert.equal(result.monthlyRx, 100);
});

test('重启和计数回退只增加新计数，全部累计不向后跳', () => {
  let row = save({}, trafficUpdate({}, metrics(900), sample(100), 'cycle', false));
  const result = trafficUpdate(row, metrics(50, 50, { boot_id: 'boot2' }), sample(1), 'cycle', false);
  assert.equal(result.rx, 950); assert.equal(result.monthlyRx, 950);
});

test('容器接口消失、恢复不重加已有流量；默认包含lo和所有接口', () => {
  const m = (nic) => metrics(Object.values(nic).reduce((n, v) => n + v[0], 0), Object.values(nic).reduce((n, v) => n + v[1], 0), { net_counters: JSON.stringify(nic) });
  let row = save({}, trafficUpdate({}, m({ eth0: [100, 100], lo: [20, 20], veth0: [80, 80] }), sample(1), 'cycle', false));
  assert.equal(row.net_rx, 200);
  row = save(row, trafficUpdate(row, m({ eth0: [110, 110], lo: [25, 25] }), sample(2), 'cycle', false));
  assert.equal(row.net_rx, 215);
  row = save(row, trafficUpdate(row, m({ eth0: [120, 120], lo: [30, 30], veth0: [90, 90] }), sample(3), 'cycle', false));
  assert.equal(row.net_rx, 240);
});

test('旧合计基线迁入分接口后不重复加入整张网卡的全部计数', () => {
  const row = { net_rx: 900, net_tx: 900, monthly_rx: 1900, monthly_tx: 1900, last_rx: 900, last_tx: 900, last_updated: 1 };
  const result = trafficUpdate(row, metrics(1000, 1000, { net_counters: '{"eth0":[800,800],"lo":[200,200]}' }), sample(1), 'cycle', false);
  assert.equal(result.rx, 2000); assert.equal(result.deltaRx, 100);
});

test('拒绝损坏和非法计数，不静默清空账本', () => {
  assert.throws(() => trafficUpdate({}, metrics(-1), sample(1), 'cycle', false));
  assert.throws(() => trafficUpdate({ traffic_state: 'bad' }, metrics(10), sample(1), 'cycle', false));
});
