// 全接口累计与周期账本分别保存。纯计算在比较并交换写入前完成，不修改历史数据。
const counter = value => {
  const number = Number(value || 0);
  if (!Number.isSafeInteger(number) || number < 0) throw new Error('流量计数无效');
  return number;
};

export function trafficUpdate(row, metrics, sample, cycle, resetEnabled) {
  const rx = counter(metrics.net_rx), tx = counter(metrics.net_tx);
  let state = {};
  try { state = JSON.parse(row.traffic_state || '{}'); } catch { throw new Error('流量基线损坏'); }
  const boot = String(metrics.boot_id || metrics.boot_time || '');
  const at = counter(sample.sample_time);
  const sameBoot = !state.boot || !boot || state.boot === boot;
  // 相同样本、同次开机的迟到样本均不推进账本。重试仍返回现有协议配置。
  if ((sample.sample_id && sample.sample_id === state.sample) || (sameBoot && at && state.at && at <= state.at)) return { duplicate: true };
  const lastRx = counter(row.last_rx), lastTx = counter(row.last_tx);
  let deltaRx = !sameBoot || rx < lastRx ? rx : rx - lastRx;
  let deltaTx = !sameBoot || tx < lastTx ? tx : tx - lastTx;
  let counters;
  if (metrics.net_counters) {
    counters = JSON.parse(metrics.net_counters);
    const entries = Object.entries(counters);
    if (!entries.length || entries.length > 512) throw new Error('网卡计数范围无效');
    for (const [name, pair] of entries) {
      if (!name || name.length > 128 || !Array.isArray(pair) || pair.length !== 2) throw new Error('网卡计数格式无效');
      pair[0] = counter(pair[0]); pair[1] = counter(pair[1]);
    }
    // 旧探针没有分接口基线时先按原合计衔接一次，不能再次加入每张网卡的完整计数。
    if (state.counters || !sameBoot || (!row.last_updated && !lastRx && !lastTx)) {
      deltaRx = 0; deltaTx = 0;
      const previous = sameBoot ? state.counters || {} : {};
      for (const [name, pair] of entries) {
        const before = Object.hasOwn(previous, name) ? previous[name] : [0, 0];
        deltaRx += pair[0] >= before[0] ? pair[0] - before[0] : pair[0];
        deltaTx += pair[1] >= before[1] ? pair[1] - before[1] : pair[1];
      }
      // 保留暂时消失的网卡基线，重新出现不能重加完整计数。
      counters = { ...previous, ...counters };
      if (Object.keys(counters).length > 512) throw new Error('保留网卡基线已达上限，请检查接口配置');
    }
  }
  let monthlyRx = counter(row.monthly_rx), monthlyTx = counter(row.monthly_tx);
  let resetMonth = row.reset_month || cycle;
  if (resetEnabled && resetMonth !== cycle) { monthlyRx = 0; monthlyTx = 0; resetMonth = cycle; }
  const lifetimeRx = row.traffic_revision ? counter(row.net_rx) : Math.max(counter(row.net_rx), counter(row.monthly_rx), lastRx);
  const lifetimeTx = row.traffic_revision ? counter(row.net_tx) : Math.max(counter(row.net_tx), counter(row.monthly_tx), lastTx);
  return {
    rx: counter(lifetimeRx + deltaRx), tx: counter(lifetimeTx + deltaTx),
    monthlyRx: counter(monthlyRx + deltaRx), monthlyTx: counter(monthlyTx + deltaTx),
    lastRx: rx, lastTx: tx, resetMonth, deltaRx, deltaTx,
    state: JSON.stringify({ boot, at, sample: sample.sample_id || '', counters }),
  };
}
