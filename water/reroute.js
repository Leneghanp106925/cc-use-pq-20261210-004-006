import { createHash } from 'node:crypto';
import { plot, station } from '../land/plots.js';
import { cart, continuation, segmentList } from '../land/routes.js';
import { assessment } from '../survey/risk.js';
import { instant, integer, label, need } from '../survey/records.js';

const validNode = id => Boolean(station(id) || plot(id));

function parseContext(state, job, raw, at) {
  const base = station(job.station);
  need(base, 'station', '未登记的水站', 404);
  const node = raw.node;
  need(typeof node === 'string' && validNode(node), 'node', '现场节点不在路网内', 422);
  const known = new Map(segmentList().map(row => [row.key, row]));
  const blocked = Array.isArray(raw.blocked) ? raw.blocked : [];
  need(blocked.length && blocked.every(key => typeof key === 'string' && known.has(key)),
    'blocked', '封路路段须来自既有路网', 422);
  need(new Set(blocked).size === blocked.length, 'blocked', '封路路段不得重复', 422);
  const completed = Array.isArray(raw.completed) ? raw.completed : [];
  const byId = new Map(job.picks.map(pick => [pick.id, pick]));
  need(new Set(completed.map(row => row?.id)).size === completed.length &&
    completed.every(row => byId.has(row?.id)), 'completed', '已办完停靠点须属于原派工且不重复', 422);
  const progress = completed.map(row => ({ id: row.id,
    liters: integer(row.liters, 0, byId.get(row.id).liters, '实浇量') }));
  const note = label(raw.note, 160, '现场说明');
  const clock = instant(raw.at, '封路确认');
  need(clock >= Date.parse(job.issuedAt) && clock <= Date.parse(at), 'time',
    '封路确认须发生在签发后、提交前');
  return { base, node, blocked, known, progress, note, clock, at: raw.at };
}

// 改道方案：返回从现场节点继续的止点、余下可服务样地和班次内返程判断，
// 并依据最新巡查指出原定服务中已无必要的样地。
export function rerouteProposal(state, job, raw, at) {
  const context = parseContext(state, job, raw, at);
  const { base, node, blocked, known, progress } = context;
  const done = new Set(progress.map(row => row.id));
  const remaining = job.picks.filter(pick => !done.has(pick.id));
  const unneeded = [];
  const candidates = [];
  for (const pick of remaining) {
    const risk = assessment(state, plot(pick.id), at);
    if (!risk.liters) {
      unneeded.push({ id: pick.id, name: pick.name, reason: risk.code, basis: risk.basis ?? pick.basis });
    } else {
      candidates.push(pick);
    }
  }
  const limits = { ...cart };
  const result = continuation(base.id, node, candidates.map(pick => pick.id), limits, blocked);
  need(result, 'blocked', '改道路段或停靠点不合法', 422);
  const served = new Set(result.stops);
  const unreachable = candidates.filter(pick => !served.has(pick.id))
    .map(pick => ({ id: pick.id, name: pick.name, reason: result.feasible ? 'tour' : 'no-return', basis: pick.basis }));
  const basis = {
    order: job.id, revision: state.revision, station: base.id, node, blocked,
    completed: progress.map(row => ({ ...row, at: context.at })),
    stops: result.stops, unneeded: unneeded.map(row => row.id),
    unreachable: unreachable.map(row => row.id), minutes: result.route?.minutes ?? null,
  };
  const stamp = createHash('sha256').update(JSON.stringify(basis)).digest('hex');
  return {
    order: job.id, revision: state.revision, stamp,
    station: { id: base.id, name: base.name }, node,
    blocked: blocked.map(key => ({ key, ...known.get(key) })),
    completed: progress, remaining: remaining.map(pick => ({ id: pick.id, name: pick.name, liters: pick.liters })),
    stops: result.stops.map(id => candidates.find(pick => pick.id === id) ?? job.picks.find(pick => pick.id === id)),
    route: result.route, home: result.home, feasible: result.feasible, reason: result.reason,
    unneeded, unreachable, pickedLiters: job.picks.reduce((sum, pick) => sum + pick.liters, 0),
    doneLiters: progress.reduce((sum, row) => sum + row.liters, 0),
  };
}

function assertRerouteOpen(job) {
  need(job.status === 'issued' || job.status === 'rerouted', 'status',
    '该派工当前不在可改道状态', 409);
}

export function reroute(state, raw, at) {
  const job = state.orders.find(row => row.id === integer(raw.id, 1, Number.MAX_SAFE_INTEGER, '派工编号'));
  need(job, 'order', '未找到该派工', 404);
  assertRerouteOpen(job);
  const proposal = rerouteProposal(state, job, raw, at);
  need(raw.stamp === proposal.stamp, 'stale', '路况、停靠点或巡查依据已变化，请重新核对', 409);
  need(proposal.feasible, 'route', '没有合规返程，不能确认继续派水', 422);
  // 重复确认同一方案只保留一趟水：进度与改道结果幂等覆盖，不新增派工。
  const previous = new Map((job.progress ?? []).map(row => [row.id, row.liters]));
  for (const row of proposal.completed) {
    need(!previous.has(row.id) || previous.get(row.id) === row.liters, 'completed',
      '已办完停靠点的实浇量与上次确认不一致', 409);
  }
  job.status = 'rerouted';
  job.progress = proposal.completed.map(row => ({ ...row }));
  job.reroutes = [...(job.reroutes ?? []), {
    at: raw.at,
    node: proposal.node, blocked: proposal.blocked.map(row => row.key),
    note: label(raw.note, 160, '现场说明'),
    stops: proposal.stops.map(pick => pick.id), route: proposal.route,
    unneeded: proposal.unneeded, unreachable: proposal.unreachable, stamp: proposal.stamp,
  }];
  return job;
}

export function halt(state, raw, at) {
  const id = integer(raw.id, 1, Number.MAX_SAFE_INTEGER, '派工编号');
  const job = state.orders.find(row => row.id === id);
  need(job, 'order', '未找到该派工', 404);
  assertRerouteOpen(job);
  const proposal = rerouteProposal(state, job, raw, at);
  need(!proposal.feasible, 'route', '仍有合规返程，应确认改道而不是停止派水', 422);
  job.status = 'halted';
  job.progress = proposal.completed.map(row => ({ ...row }));
  job.halt = {
    at: at, node: proposal.node,
    blocked: proposal.blocked.map(row => row.key),
    note: label(raw.note, 160, '现场说明'),
    reason: proposal.reason, unneeded: proposal.unneeded,
    unreachable: proposal.unreachable, stamp: proposal.stamp,
  };
  return job;
}

export function turnIn(state, raw, at) {
  const id = integer(raw.id, 1, Number.MAX_SAFE_INTEGER, '派工编号');
  const job = state.orders.find(row => row.id === id);
  need(job, 'order', '未找到该派工', 404);
  need(job.status === 'rerouted' || job.status === 'halted', 'status',
    '只有在外改道或停派的派工可以登记回站退水', 409);
  job.status = 'returned';
  job.closedAt = at;
  job.returnNote = label(raw.note, 160, '回站说明');
  return job;
}

// 改道后的实浇登记仍归原派工：先办完的停靠点用进度量锁定，新增停靠点逐样地登记。
export function reroutedDelivery(job, raw, at) {
  const progress = new Map(job.progress.map(row => [row.id, row.liters]));
  const served = new Set(job.reroutes.at(-1).stops);
  need(Array.isArray(raw.delivery) &&
    raw.delivery.length === job.progress.length + served.size,
    'delivery', '须逐个填写已办完和改道后停靠点的实浇量');
  const rows = [];
  for (const pick of job.picks) {
    const item = raw.delivery.find(row => row?.id === pick.id);
    if (progress.has(pick.id)) {
      need(item && Number(item.liters) === progress.get(pick.id), 'delivery',
        '已发生的实浇量归原地块，不能改动');
      rows.push({ id: pick.id, liters: progress.get(pick.id) });
    } else if (served.has(pick.id)) {
      need(item, 'delivery', '缺少改道停靠点的实浇量');
      rows.push({ id: pick.id, liters: integer(item.liters, 0, pick.liters, '实浇量') });
    }
  }
  need(rows.some(row => row.liters > 0), 'delivery', '未实际出水时请回站退水');
  const clock = instant(raw.at, '浇灌');
  need(clock >= Date.parse(job.issuedAt) && clock <= Date.parse(at), 'time', '浇灌须发生在签发后、提交前');
  job.status = 'watered';
  job.wateredAt = raw.at;
  job.delivery = job.picks.map(pick => rows.find(row => row.id === pick.id) ?? { id: pick.id, liters: 0 });
  job.deliveryNote = label(raw.note, 160, '浇灌说明');
  return job;
}

// 供库存核算：外出且未回站派工的余水仍被承诺，不能被另一班重新派出。
export function outbound(state) {
  return state.orders.filter(job => job.status === 'issued' || job.status === 'rerouted' ||
    job.status === 'halted').map(job => {
      const progress = new Map((job.progress ?? []).map(row => [row.id, row.liters]));
      const reserved = job.picks.reduce((sum, pick) =>
        sum + pick.liters - (progress.get(pick.id) ?? 0), 0);
      return { id: job.id, station: job.station, status: job.status, crew: job.crew, reserved };
    });
}
