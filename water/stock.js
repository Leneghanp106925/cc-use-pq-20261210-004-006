import { station } from '../land/plots.js';
import { need } from '../survey/records.js';

const away = ['issued', 'rerouted', 'halted'];

// 已发生的实浇量一律计入已用；外出未回站派工的余水继续预留，回站退水后释放。
export function balance(state, id) {
  const depot = station(id);
  need(depot, 'station', '未登记的水站', 404);
  const jobs = state.orders.filter(row => row.station === id);
  let reserved = 0;
  let used = 0;
  let outside = 0;
  for (const job of jobs) {
    const progress = new Map((job.progress ?? []).map(row => [row.id, row.liters]));
    const picked = job.picks.reduce((sum, pick) => sum + pick.liters, 0);
    const realized = (job.delivery ?? []).reduce((sum, row) => sum + row.liters, 0) ||
      (job.status === 'halted' || job.status === 'rerouted' || job.status === 'returned'
        ? [...progress.values()].reduce((sum, liters) => sum + liters, 0)
        : 0);
    used += realized;
    if (away.includes(job.status)) {
      const sum = picked - realized;
      reserved += sum;
      outside += sum;
    }
  }
  return { capacity: depot.capacity, shift: depot.shift, reserved, used, away: outside,
    available: depot.capacity - used - reserved };
}

export function activePlots(state) {
  return new Set(state.orders.flatMap(job => {
    if (job.status === 'issued') return job.picks.map(pick => pick.id);
    if (job.status === 'watered') return job.delivery.filter(row => row.liters > 0).map(row => row.id);
    if (job.status === 'rerouted' || job.status === 'halted' || job.status === 'returned') {
      const watered = new Set((job.progress ?? []).filter(row => row.liters > 0).map(row => row.id));
      if (job.status === 'returned') return [...watered];
      const dropped = new Set([
        ...(job.halt?.unneeded ?? []).map(row => row.id),
        ...(job.reroutes ?? []).flatMap(row => row.unneeded.map(item => item.id)),
      ]);
      return job.picks.map(pick => pick.id)
        .filter(id => watered.has(id) || !dropped.has(id));
    }
    return [];
  }));
}

export function resources(state, id) {
  const pool = balance(state, id);
  return { ...pool, budget: Math.min(pool.shift, pool.available) };
}
