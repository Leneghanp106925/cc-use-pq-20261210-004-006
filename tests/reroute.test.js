import assert from 'node:assert/strict';
import test from 'node:test';
import { plan } from '../water/planning.js';
import { balance, activePlots } from '../water/stock.js';
import { rerouteProposal, outbound } from '../water/reroute.js';
import { continuation, dispatchRoute } from '../land/routes.js';
import { trace } from '../logbook/trace.js';

const start = '2026-12-01T10:00:00.000Z';
const blockedAt = '2026-12-01T10:25:00.000Z';

function sample(id, extra = {}) {
  return {
    plot: id, at: '2026-12-01T09:00:00.000Z',
    sampled: 10, alive: 5, moisture: 12, symptoms: 0,
    observer: '西线巡查', note: '幼苗抽查', ...extra,
  };
}

async function simulator() {
  const { openBook } = await import('../logbook/database.js');
  let at = start;
  const book = openBook(':memory:', () => new Date(at));
  return {
    book,
    setClock: next => { at = next; },
    preview: (station = 'west') => plan(book.snapshot(), station, book.now()),
    issue: (key, current) => {
      const candidate = current ?? plan(book.snapshot(), 'west', book.now());
      return book.perform('issue', key, {
        crew: '西沟作业队', station: candidate.station, stamp: candidate.stamp,
      }).value;
    },
  };
}

test('续派沿原次序插入，封路后无合规返程时明确返回不可行', () => {
  const ok = continuation('west', 'ridge', ['terrace'], undefined, ['ridge:terrace']);
  assert.equal(ok.feasible, true);
  assert.deepEqual(ok.stops, ['terrace']);
  assert.ok(ok.route.minutes <= 90);
  const cut = continuation('west', 'ridge', ['terrace'], undefined, ['ridge:west', 'ridge:terrace']);
  assert.equal(cut.feasible, false);
  assert.equal(cut.reason, 'no-return');
  assert.equal(cut.route, null);
  assert.equal(continuation('west', 'ridge', ['terrace'], undefined, ['not:road']), null);
  assert.equal(dispatchRoute('west', ['ridge', 'terrace']).minutes, 33);
});

test('改道方案完整裁决（止点、返程、湿度无必要）', async () => {
  const sim = await simulator();
  const { book, setClock, issue } = sim;
  book.perform('observe', 'reroute-ridge-01', sample('ridge'));
  book.perform('observe', 'reroute-terrace-1', sample('terrace', { moisture: 20 }));
  const job = issue('reroute-issue-01');
  setClock('2026-12-01T10:30:00.000Z');
  const proposal = rerouteProposal(book.snapshot(), job, {
    node: 'ridge', blocked: ['ridge:terrace'],
    completed: [{ id: 'ridge', liters: 60 }],
    at: blockedAt, note: '岭口塌方',
  }, book.now());
  assert.equal(proposal.feasible, true);
  assert.deepEqual(proposal.stops.map(pick => pick.id), ['terrace']);
  assert.equal(proposal.stops.at(-1).id, 'terrace');
  assert.deepEqual(proposal.home.path, ['ridge', 'west']);
  assert.ok(proposal.route.minutes <= 90);
  assert.deepEqual(proposal.completed, [{ id: 'ridge', liters: 60 }]);

  book.perform('observe', 'reroute-wet-terra', sample('terrace', {
    at: '2026-12-01T10:10:00.000Z', moisture: 41,
  }));
  const wet = rerouteProposal(book.snapshot(), job, {
    node: 'ridge', blocked: ['ridge:terrace'],
    completed: [{ id: 'ridge', liters: 60 }],
    at: '2026-12-01T10:26:00.000Z', note: '岭口塌方',
  }, book.now());
  assert.deepEqual(wet.unneeded.map(row => row.id), ['terrace']);
  assert.equal(wet.unneeded[0].reason, 'normal');
  assert.deepEqual(wet.stops, []);
  assert.equal(wet.feasible, true);
  book.close();
});

test('无合规返程只能停派，确认后余量在回站时才释放', async () => {
  const { book, setClock, issue } = await simulator();
  book.perform('observe', 'halt-ridge-0001', sample('ridge'));
  book.perform('observe', 'halt-terrace-01', sample('terrace', { moisture: 20 }));
  const job = issue('halt-issue-0001');
  setClock('2026-12-01T10:30:00.000Z');
  const proposal = rerouteProposal(book.snapshot(), job, {
    node: 'ridge', blocked: ['ridge:west', 'ridge:terrace'],
    completed: [{ id: 'ridge', liters: 60 }],
    at: blockedAt, note: '两处塌方',
  }, book.now());
  assert.equal(proposal.feasible, false);
  assert.equal(proposal.reason, 'no-return');
  assert.throws(() => book.perform('reroute', 'reroute-blocked-1', {
    id: job.id, stamp: proposal.stamp, node: 'ridge',
    blocked: ['ridge:west', 'ridge:terrace'],
    completed: [{ id: 'ridge', liters: 60 }],
    at: blockedAt, note: '两处塌方',
  }), { code: 'route', status: 422 });
  const halted = book.perform('halt', 'halt-confirm-01', {
    id: job.id, stamp: proposal.stamp, node: 'ridge',
    blocked: ['ridge:west', 'ridge:terrace'],
    completed: [{ id: 'ridge', liters: 60 }],
    at: blockedAt, note: '两处塌方',
  }).value;
  assert.equal(halted.status, 'halted');
  assert.deepEqual(balance(book.snapshot(), 'west'),
    { capacity: 420, shift: 210, reserved: 72, used: 60, away: 72, available: 288 });
  assert.deepEqual([...activePlots(book.snapshot())], ['ridge', 'terrace']);
  assert.deepEqual(outbound(book.snapshot()).map(row => [row.id, row.reserved, row.status]),
    [[1, 72, 'halted']]);
  const replan = plan(book.snapshot(), 'west', book.now());
  assert.equal(replan.pool.available, 288);
  assert.equal(replan.excluded.find(row => row.id === 'terrace').reason, 'active');
  setClock('2026-12-01T11:10:00.000Z');
  const returned = book.perform('turnin', 'halt-turnin-001', {
    id: 1, note: '人车安全回站，余水退回',
  }).value;
  assert.equal(returned.status, 'returned');
  assert.deepEqual(balance(book.snapshot(), 'west'),
    { capacity: 420, shift: 210, reserved: 0, used: 60, away: 0, available: 360 });
  const second = plan(book.snapshot(), 'west', book.now());
  assert.deepEqual(second.picks.map(row => row.id), ['terrace']);
  assert.equal(second.liters, 60);
  const reissue = issue('halt-reissue-01', second);
  assert.equal(reissue.id, 2);
  assert.equal(balance(book.snapshot(), 'west').reserved, 60);
  book.close();
});

test('重复确认不制造第二趟水，已实浇量锁定在原地块', async () => {
  const { book, setClock, issue } = await simulator();
  book.perform('observe', 'dup-ridge-0001', sample('ridge'));
  book.perform('observe', 'dup-terrace-01', sample('terrace', { moisture: 20 }));
  const job = issue('dup-issue-0001');
  setClock('2026-12-01T10:30:00.000Z');
  const first = rerouteProposal(book.snapshot(), job, {
    node: 'ridge', blocked: ['ridge:terrace'],
    completed: [{ id: 'ridge', liters: 60 }],
    at: blockedAt, note: '岭口塌方',
  }, book.now());
  const payload = {
    id: 1, node: 'ridge', blocked: ['ridge:terrace'],
    completed: [{ id: 'ridge', liters: 60 }], at: blockedAt, note: '岭口塌方',
  };
  const confirmed = book.perform('reroute', 'dup-reroute-01',
    { ...payload, stamp: first.stamp }).value;
  assert.equal(confirmed.status, 'rerouted');
  assert.equal(book.snapshot().orders.length, 1);
  const replay = book.perform('reroute', 'dup-reroute-01', { ...payload, stamp: first.stamp });
  assert.equal(replay.replayed, true);
  assert.equal(replay.value.reroutes.length, 1);
  const refreshed = rerouteProposal(book.snapshot(), job, {
    ...payload, at: '2026-12-01T10:26:00.000Z',
  }, book.now());
  const again = book.perform('reroute', 'dup-reroute-02', {
    ...payload, stamp: refreshed.stamp, at: '2026-12-01T10:26:00.000Z',
  }).value;
  assert.equal(book.snapshot().orders.length, 1);
  assert.equal(again.reroutes.length, 2);
  const conflict = rerouteProposal(book.snapshot(), job, {
    ...payload, completed: [{ id: 'ridge', liters: 61 }],
  }, book.now());
  assert.throws(() => book.perform('reroute', 'dup-reroute-03', {
    ...payload, stamp: conflict.stamp, completed: [{ id: 'ridge', liters: 61 }],
  }), { code: 'completed', status: 409 });
  setClock('2026-12-01T11:00:00.000Z');
  const watered = book.perform('deliver', 'dup-deliver-01', {
    id: 1, at: '2026-12-01T10:50:00.000Z', note: '改道后送达',
    delivery: [{ id: 'ridge', liters: 60 }, { id: 'terrace', liters: 40 }],
  }).value;
  assert.equal(watered.status, 'watered');
  assert.deepEqual(watered.delivery, [{ id: 'ridge', liters: 60 }, { id: 'terrace', liters: 40 }]);
  assert.equal(balance(book.snapshot(), 'west').used, 100);
  // 已出水的派工不能再二次登记
  assert.throws(() => book.perform('deliver', 'dup-deliver-02', {
    id: 1, at: '2026-12-01T10:51:00.000Z', note: '试图改动原地块',
    delivery: [{ id: 'ridge', liters: 59 }, { id: 'terrace', liters: 40 }],
  }), { code: 'status' });
  // 改道确认阶段改动已实浇量同样被拦截，原地块量保持 60
  assert.deepEqual(book.snapshot().orders[0].delivery,
    [{ id: 'ridge', liters: 60 }, { id: 'terrace', liters: 40 }]);
  const events = trace(book.snapshot(), 'ridge').events.map(row => row.kind);
  assert.ok(events.includes('delivery'));
  assert.ok(events.includes('reroute'));
  book.close();
});

test('无效现场输入在写入前被拦截', async () => {
  const { book, setClock, issue } = await simulator();
  book.perform('observe', 'bad-ridge-0001', sample('ridge'));
  const job = issue('bad-issue-0001');
  setClock('2026-12-01T10:30:00.000Z');
  const base = {
    node: 'ridge', blocked: ['ridge:terrace'],
    completed: [{ id: 'ridge', liters: 60 }], at: blockedAt, note: '岭口塌方',
  };
  for (const override of [
    { node: 'nowhere' },
    { blocked: ['ridge:terrace', 'ridge:terrace'] },
    { blocked: ['ghost:road'] },
    { completed: [{ id: 'hollow', liters: 1 }] },
    { completed: [{ id: 'ridge', liters: 9999 }] },
    { at: '2026-12-01T09:59:59.000Z' },
  ]) {
    assert.throws(() => rerouteProposal(book.snapshot(), job, { ...base, ...override }, book.now()));
  }
  // 合法输入下用过旧签发戳记会被拒绝
  const valid = rerouteProposal(book.snapshot(), job, base, book.now());
  const tampered = valid.stamp.slice(0, -1) + (valid.stamp.at(-1) === '0' ? '1' : '0');
  assert.throws(() => book.perform('reroute', 'bad-reroute-01', {
    id: job.id, ...base, stamp: tampered,
  }), { code: 'stale', status: 409 });
  book.close();
});
