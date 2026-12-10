import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createField } from '../server.js';
import { openBook } from '../logbook/database.js';

const at = '2026-12-01T10:15:00.000Z';

async function serve(t) {
  const root = await mkdtemp(join(tmpdir(), 'hill-http-'));
  const book = openBook(join(root, 'state.db'), () => new Date(at));
  const folder = join(root, 'assets');
  await mkdir(folder);
  await writeFile(join(root, 'index.html'), '<title>山林巡查台</title>');
  await writeFile(join(folder, 'main-cold.js'), 'export {};');
  const app = createField(book, root);
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(async () => {
    await new Promise(resolve => app.close(resolve));
    book.close();
    await rm(root, { recursive: true, force: true });
  });
  const origin = 'http://127.0.0.1:' + app.address().port;
  const get = path => fetch(origin + path);
  const post = (action, request, data) => fetch(origin + '/api/write/' + action, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ request, data }),
  });
  return { get, post, origin };
}

const survey = {
  plot: 'ridge', at: '2026-12-01T08:55:00.000Z', sampled: 10, alive: 8, moisture: 14,
  symptoms: 0, observer: '=调度,核对', note: '现场记录"坡根"',
};

test('HTTP 补传与并发签发跨越巡查、方案、库存和下载', async t => {
  const { get, post } = await serve(t);
  const initial = await (await get('/api/overview')).json();
  assert.equal(initial.revision, 0);
  assert.equal(initial.plots.find(row => row.id === 'ridge').risk.code, 'unseen');
  const opened = await post('observe', 'sync-once', survey);
  assert.equal(opened.status, 201);
  const record = await opened.json();
  const replay = await post('observe', 'sync-once', survey);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), { ...record, replayed: true });
  assert.equal((await post('observe', 'sync-once', { ...survey, alive: 7 })).status, 409);
  const preview = await (await get('/api/plan?station=west')).json();
  assert.equal(preview.picks[0].basis, 1);
  const fresher = await post('observe', 'another-late-arrival', {
    ...survey, at: '2026-11-30T08:55:00.000Z', moisture: 60,
  });
  assert.equal((await fresher.json()).value.latest, false);
  const rejected = await post('issue', 'dispatch-try-1', { station: 'west', stamp: preview.stamp, crew: '巡查班' });
  assert.equal(rejected.status, 409);
  const revised = await (await get('/api/plan?station=west')).json();
  assert.equal(revised.revision, 2);
  assert.deepEqual(revised.picks, preview.picks);
  const crew = { station: 'west', stamp: revised.stamp, crew: '巡查班' };
  const competitors = await Promise.all([
    post('issue', 'dispatch-try-1', crew), post('issue', 'dispatch-try-2', crew),
  ]);
  assert.deepEqual(competitors.map(row => row.status).sort(), [201, 409]);
  const accepted = await competitors.find(row => row.status === 201).json();
  assert.equal(accepted.value.id, 1);
  const orders = await (await get('/api/orders?status=issued')).json();
  assert.deepEqual(orders.orders, [accepted.value]);
  const after = await (await get('/api/overview')).json();
  assert.equal(after.stations.find(row => row.id === 'west').pool.reserved, 117);
  assert.equal(after.stations.find(row => row.id === 'east').pool.reserved, 0);
  const trail = await (await get('/api/trace?plot=ridge')).json();
  assert.deepEqual(trail.events.map(row => [row.kind, row.number]), [
    ['observation', 2], ['observation', 1], ['issue', 1],
  ]);
  const download = await get('/api/trace.csv?plot=ridge');
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-disposition'), 'attachment; filename="ridge-patrol.csv"');
  assert.match(download.headers.get('content-type'), /^text\/csv/);
  const csv = await download.text();
  assert.match(csv, /"'=调度,核对"/);
  assert.match(csv, /"现场记录""坡根"""/);
  assert.match(csv, /青石岭,签发预留,1/);
});

test('资源缓存、快速错误和趋势条数维持各自边界', async t => {
  const { origin, get, post } = await serve(t);
  const first = await get('/');
  assert.equal(first.headers.get('cache-control'), 'no-cache');
  assert.match(await first.text(), /山林巡查台/);
  const resource = await get('/assets/main-cold.js');
  assert.match(resource.headers.get('cache-control'), /immutable/);
  assert.match(resource.headers.get('content-type'), /^text\/javascript/);
  assert.equal(resource.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await resource.text(), 'export {};');
  assert.equal((await get('/package.json')).status, 404);
  assert.equal((await get('/api/trend?plot=ridge&limit=0')).status, 400);
  assert.equal((await get('/api/trend?plot=ridge&limit=61')).status, 400);
  assert.equal((await get('/api/trend?plot=missing')).status, 404);
  assert.equal((await get('/api/orders?status=missing')).status, 400);
  assert.equal((await get('/api/trace.csv?plot=missing')).status, 404);
  assert.equal((await get('/api/plan?station=missing')).status, 404);
  assert.equal((await fetch(origin + '/api/write/observe', { method: 'POST', body: 'x' })).status, 415);
  const nonsense = await fetch(origin + '/api/write/observe', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{',
  });
  assert.equal(nonsense.status, 400);
  assert.equal((await nonsense.json()).code, 'json');
  const tooBig = await post('observe', 'valid-key', { ...survey, note: '过'.repeat(3000) });
  assert.equal(tooBig.status, 413);
  assert.equal((await tooBig.json()).code, 'size');
  assert.equal((await post('observe', 'good-one', survey)).status, 201);
  assert.equal((await post('observe', 'good-two', {
    ...survey, at: '2026-12-01T09:55:00.000Z', moisture: 25,
  })).status, 201);
  const recent = await get('/api/trend?plot=ridge&limit=1');
  assert.equal(recent.headers.get('cache-control'), 'no-store');
  const latest = await recent.json();
  assert.equal(latest.total, 2);
  assert.equal(latest.records.length, 1);
  assert.equal(latest.records[0].id, 2);
  assert.equal(latest.records[0].moisture, 25);
  assert.equal(latest.records[0].lagMinutes, 20);
});

test('推车改道接口给出方案与停派裁决，回站后余水才可重派', async t => {
  const { origin, get, post } = await serve(t);
  for (const [plot, moisture] of [['ridge', 25], ['terrace', 25]]) {
    const res = await post('observe', 'reroute-obs-' + plot + '-01', {
      ...survey, plot, moisture, note: '土层缺水',
    });
    assert.equal(res.status, 201);
  }
  const plan = await (await get('/api/plan?station=west')).json();
  assert.deepEqual(plan.picks.map(row => row.id), ['ridge', 'terrace']);
  const issued = await post('issue', 'reroute-issue-0001', {
    station: 'west', stamp: plan.stamp, crew: '西坡作业班',
  });
  assert.equal(issued.status, 201);
  // 基础接口回传原派工与原路线，不含方案
  const base = await (await get('/api/reroute?order=1')).json();
  assert.equal(base.order.id, 1);
  assert.equal(base.proposal, undefined);
  assert.ok(base.order.route.legs.length);
  const query = new URLSearchParams({
    order: '1', node: 'ridge', blocked: 'ridge:terrace', 'completed': 'ridge:78',
    at, note: '岭口封路',
  });
  const feasible = await (await get('/api/reroute?' + query)).json();
  assert.equal(feasible.proposal.feasible, true);
  assert.deepEqual(feasible.proposal.stops.map(row => row.id), ['terrace']);
  const confirmed = await post('reroute', 'reroute-confirm-01', {
    id: 1, stamp: feasible.proposal.stamp, node: 'ridge', blocked: ['ridge:terrace'],
    completed: [{ id: 'ridge', liters: 78 }], at, note: '岭口封路',
  });
  assert.equal(confirmed.status, 201);
  assert.equal((await confirmed.json()).value.status, 'rerouted');
  // 同一办理号重放不产生第二趟水
  const replay = await post('reroute', 'reroute-confirm-01', {
    id: 1, stamp: feasible.proposal.stamp, node: 'ridge', blocked: ['ridge:terrace'],
    completed: [{ id: 'ridge', liters: 78 }], at, note: '岭口封路',
  });
  assert.equal(replay.status, 200);
  // 无合规返程的方案不能确认改道，只能停派
  const cut = new URLSearchParams({
    order: '1', node: 'ridge', blocked: 'ridge:west,ridge:terrace', 'completed': 'ridge:78',
    at, note: '两处塌方',
  });
  const blockedProposal = await (await get('/api/reroute?' + cut)).json();
  assert.equal(blockedProposal.proposal.feasible, false);
  const forbidden = await post('reroute', 'reroute-forbidden-1', {
    id: 1, stamp: blockedProposal.proposal.stamp, node: 'ridge',
    blocked: ['ridge:west', 'ridge:terrace'],
    completed: [{ id: 'ridge', liters: 78 }], at, note: '两处塌方',
  });
  assert.equal(forbidden.status, 422);
  const halted = await post('halt', 'reroute-halt-0001', {
    id: 1, stamp: blockedProposal.proposal.stamp, node: 'ridge',
    blocked: ['ridge:west', 'ridge:terrace'],
    completed: [{ id: 'ridge', liters: 78 }], at, note: '两处塌方',
  });
  assert.equal(halted.status, 201);
  // 外出未回站时余水仍预留
  const whileOutside = await (await get('/api/plan?station=west')).json();
  assert.equal(whileOutside.pool.reserved, 96);
  assert.ok(whileOutside.outbound.some(row => row.id === 1 && row.reserved === 96));
  const returned = await post('turnin', 'reroute-turnin-01', {
    id: 1, note: '人车安全回站，余水退回',
  });
  assert.equal(returned.status, 201);
  const afterReturn = await (await get('/api/plan?station=west')).json();
  assert.equal(afterReturn.pool.reserved, 0);
  assert.equal(afterReturn.pool.used, 78);
  // 非法路段和未知派工被拦截
  const badRoad = await get('/api/reroute?order=1&node=ridge&blocked=ghost:road&at=' + encodeURIComponent(at));
  assert.equal(badRoad.status, 422);
  assert.equal((await get('/api/reroute?order=99')).status, 404);
  assert.equal((await get('/api/orders?status=halted')).status, 200);
  assert.equal((await get('/api/orders?status=unknown')).status, 400);
});
