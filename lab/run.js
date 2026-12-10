import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { build } from './bundle.js';
import { launch, record } from './browser.js';
import { compare } from './metric.js';
import { openBook } from '../logbook/database.js';
import { createField } from '../server.js';
import { plan } from '../water/planning.js';

const fresh = '2026-12-01T10:00:00.000Z';
const later = '2026-12-01T10:04:00.000Z';

function seed(book) {
  book.perform('observe', 'fixture-terrace', {
    plot: 'terrace', at: '2026-12-01T08:55:00.000Z',
    sampled: 10, alive: 8, moisture: 12, symptoms: 4, observer: '巡山甲', note: '松针出现成片病斑',
  });
  book.perform('observe', 'fixture-grove', {
    plot: 'grove', at: '2026-11-25T08:55:00.000Z',
    sampled: 10, alive: 6, moisture: 7, symptoms: 0, observer: '巡山甲', note: '巡查已间隔数日',
  });
}

const link = (page, name) => page.getByRole('link', { name, exact: true }).click();
const click = (page, name) => page.getByRole('button', { name, exact: true }).click();
function text(locator) {
  return locator.textContent();
}

async function rerouteSeeding(book) {
  const dry = (plot, moisture = 25) => book.perform('observe', 'seed-dry-' + plot + '-01', {
    plot, at: '2026-12-01T08:55:00.000Z',
    sampled: 10, alive: 8, moisture, symptoms: 0, observer: '巡山甲', note: '土层缺水',
  });
  await dry('ridge');
  await dry('terrace');
  const candidate = plan(book.snapshot(), 'west', book.now());
  book.perform('issue', 'seed-reroute-order-1', {
    crew: '西坡作业班', station: 'west', stamp: candidate.stamp,
  });
}

async function diversion(page, origin, context, stage, advance, { feasible }) {
  await page.goto(origin + '/?view=dispatch&station=west');
  await stage('dispatch');
  performanceMark(page, 'cold:end');
  const cold = await byteWindow(page, 0, 'cold:end');
  assert.ok(cold.scripts + cold.api <= 15000, '冷开文字路线传输超限');
  await page.locator('[data-outbound="1"]').waitFor();
  await link(page, '办理改道');
  await stage('reroute');
  await page.getByLabel('当前所在路网节点').selectOption('ridge');
  if (!feasible) {
    for (const segment of ['ridge:terrace', 'ridge:west']) {
      await page.locator('input[value="' + segment + '"]').check();
    }
    await page.locator('input[name="done-ridge"]').check();
  } else {
    await page.locator('input[value="ridge:terrace"]').check();
    await page.locator('input[name="done-ridge"]').check();
  }
  await page.getByLabel('现场说明').fill('岭口临时封路，按现场节点改道');
  performanceMark(page, 'evidence:start');
  await click(page, '核对改道方案');
  await page.locator('[data-proposal="' + (feasible ? 'feasible' : 'halt') + '"]').waitFor();
  performanceMark(page, 'proposal:ready');
  const added = await byteWindow(page, 'evidence:start', 'proposal:ready');
  assert.ok(added.scripts + added.api <= 10000, '改道方案传输超限');
  const banner = page.locator('[data-feasible]');
  assert.equal(await banner.getAttribute('data-feasible'), feasible ? 'true' : 'false');
  if (feasible) {
    await page.locator('[data-serve="terrace"]').waitFor();
    await click(page, '确认改道并继续派水');
    await page.getByText('已改道').first().waitFor();
  } else {
    // 无法往返时界面不得出现可继续出水的承诺
    assert.equal(await page.getByRole('button', { name: '确认改道并继续派水' }).count(), 0);
    await page.locator('[data-unreachable="terrace"]').waitFor();
    await click(page, '确认停止继续派水');
    await page.getByText('已停派').first().waitFor();
    await page.getByLabel('回站说明').fill('人车安全回站，余水交回重新安排');
    await click(page, '登记回站退水');
    await page.getByText('已回站退水').first().waitFor();
  }
  const sequence = await page.evaluate(() =>
    performance.getEntriesByType('resource')
      .filter(entry => new URL(entry.name).pathname.startsWith('/api/'))
      .sort((a, b) => a.startTime - b.startTime)
      .map(entry => new URL(entry.name).pathname + new URL(entry.name).search));
  return { cold, added, sequence, feasible };
}

async function performanceMark(page, name) {
  await page.evaluate(mark => performance.mark(mark), name);
}

async function byteWindow(page, startMark, endMark) {
  return page.evaluate(([startName, endName]) => {
    const marks = new Map(performance.getEntriesByType('mark').map(mark => [mark.name, mark.startTime]));
    const lower = startName === 0 ? 0 : marks.get(startName);
    const upper = marks.get(endName);
    let scripts = 0;
    let api = 0;
    const requests = [];
    for (const entry of performance.getEntriesByType('resource')) {
      if (entry.responseEnd <= lower || entry.responseEnd > upper) continue;
      const path = new URL(entry.name).pathname;
      if (path.startsWith('/assets/')) scripts += entry.encodedBodySize;
      else if (path.startsWith('/api/')) api += entry.encodedBodySize;
      else continue;
      requests.push(path);
    }
    return { scripts, api, requests };
  }, [startMark, endMark]);
}

async function observation(page, at, moisture, note) {
  await page.getByLabel('巡查时间（UTC）').fill(at);
  await page.getByLabel('湿度（%）').fill(String(moisture));
  await page.getByLabel('巡查员').fill('北坡巡查班');
  await page.getByLabel('现场备注').fill(note);
  await click(page, '保存巡查');
}

async function canvasSeal(page) {
  const json = await page.locator('canvas').evaluateAll(elements => elements.map(canvas => canvas.toDataURL()));
  return createHash('sha256').update(JSON.stringify(json)).digest('hex');
}

async function tour(page, origin, context, stage, forward) {
  await page.goto(origin);
  await stage('home');
  await link(page, '记录青石岭');
  await stage('record');
  await context.setOffline(true);
  await observation(page, '2026-12-01T09:40', 11, '土层干裂');
  await page.getByRole('status').getByText(/本机草稿已保留/).waitFor();
  await page.locator('[data-outbox="1"]').waitFor();
  await context.setOffline(false);
  await click(page, '补传记录');
  await page.locator('[data-outbox="0"]').waitFor();
  await observation(page, '2026-12-01T07:00', 52, '较早哨点记录晚传');
  await page.getByRole('status').getByText(/已确认上传 1 条/).waitFor();
  await page.locator('[data-outbox="0"]').waitFor();

  await link(page, '补水派工');
  await stage('dispatch');
  assert.equal(await page.locator('[data-budget]').getAttribute('data-budget'), '117');
  const excluded = await text(page.locator('[data-excluded="terrace"]'));
  assert.match(excluded, /病斑待核查/);
  await page.getByLabel('班组名称').fill('西坡作业班');
  await click(page, '签发补水派工');
  await page.locator('[data-water="303"]').waitFor();
  forward();
  await link(page, '打开作业台账');
  await stage('ledger');
  await page.getByLabel('青石岭实浇（升）').fill('100');
  await page.getByLabel('浇灌时间（UTC）').fill('2026-12-01T10:02');
  await page.getByLabel('办理说明').fill('按实浇量结算');
  await click(page, '登记实浇量');
  await page.locator('[data-order-status="watered"]').waitFor();
  const delivery = await text(page.locator('[data-delivered="ridge"]'));
  await click(page, '核对浇后复查');
  await page.getByRole('status').getByText(/仍缺少浇灌后/).waitFor();
  await link(page, '巡查记录');
  await stage('record');
  await observation(page, '2026-12-01T10:03', 47, '浇后复测恢复');
  await page.getByRole('status').getByText(/已确认上传 1 条/).waitFor();
  await link(page, '作业台账');
  await page.locator('[data-order-status="watered"]').waitFor();
  await click(page, '核对浇后复查');
  await page.locator('[data-order-status="closed"]').waitFor();
  const events = await page.locator('[data-event]').evaluateAll(rows => rows.map(row => row.dataset.event));
  assert.deepEqual(events, ['followup', 'observation', 'delivery', 'issue', 'observation', 'observation']);
  const downloadReady = page.waitForEvent('download');
  await link(page, '下载轨迹 CSV');
  const download = await downloadReady;
  assert.equal(download.suggestedFilename(), 'ridge-patrol.csv');
  const stream = await download.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const csv = Buffer.concat(chunks).toString('utf8');
  assert.match(csv, /青石岭,实浇,1,/);
  assert.match(csv, /青石岭,浇后复查,1,/);
  const traceSeal = createHash('sha256').update(csv).digest('hex');
  const followup = await text(page.locator('[data-followup="ridge"]'));
  assert.match(followup, /湿度恢复/);
  await link(page, '地形与趋势');
  await stage('terrain');
  await page.locator('[data-series="ridge"][data-count="3"]').waitFor();
  const visits = await page.locator('[data-reading]').evaluateAll(rows => rows.map(row => Number(row.dataset.reading)));
  assert.deepEqual(visits, [4, 3, 5]);
  const pixels = await canvasSeal(page);
  await link(page, '补水派工');
  await stage('dispatch');
  const stock = await text(page.locator('[data-water="320"]'));
  return { stock, excluded, delivery, followup, visits, pixels, events, traceSeal };
}

async function mobile(page, origin, context, stage) {
  await page.goto(origin);
  await stage('home');
  await link(page, '地形与趋势');
  await stage('terrain');
  await page.getByLabel('查看样地').selectOption('terrace');
  await page.locator('[data-series="terrace"][data-count="1"]').waitFor();
  const reads = await page.locator('[data-reading]').allTextContents();
  assert.match(reads[0], /12%/);
  await page.getByLabel('查看样地').selectOption('grove');
  await page.locator('[data-series="grove"][data-count="1"]').waitFor();
  const next = await page.locator('[data-reading]').allTextContents();
  assert.match(next[0], /7%/);
  await stage('terrain');
  return { reads, next, pixels: await canvasSeal(page) };
}

async function run(engine, folder, task, narrow, setup = seed) {
  let clock = fresh;
  const book = openBook(':memory:', () => new Date(clock));
  setup(book);
  const web = createField(book, folder);
  try {
    web.listen(0, '127.0.0.1');
    await once(web, 'listening');
    const origin = 'http://127.0.0.1:' + web.address().port;
    return await record(engine, origin, (page, context, stage) =>
      task(page, origin, context, stage, () => { clock = later; }), narrow);
  } finally {
    await new Promise(resolve => web.close(resolve));
    book.close();
  }
}

export async function acceptance() {
  const root = await mkdtemp(join(tmpdir(), 'hill-browser-'));
  let engine;
  try {
    for (const mode of ['split', 'single']) {
      const folder = join(root, mode);
      await mkdir(folder);
      await build(folder, mode);
    }
    engine = await launch();
    const split = await run(engine, join(root, 'split'), tour, false);
    const single = await run(engine, join(root, 'single'), tour, false);
    const narrow = await run(engine, join(root, 'split'), mobile, true);
    const feasible = await run(engine, join(root, 'split'),
      (page, origin, context, stage, advance) =>
        diversion(page, origin, context, stage, advance, { feasible: true }), true, rerouteSeeding);
    const blocked = await run(engine, join(root, 'split'),
      (page, origin, context, stage, advance) =>
        diversion(page, origin, context, stage, advance, { feasible: false }), true, rerouteSeeding);
    const comparison = compare(split, single);
    assert.deepEqual(split.actual, single.actual);
    assert.ok(comparison.saved > 0);
    assert.equal(split.stages[0].scripts.requests, 1);
    assert.ok(split.coverage.length >= 5);
    assert.equal(single.coverage.length, 1);
    for (const trace of [split, single, narrow, feasible, blocked]) {
      assert.deepEqual(trace.errors, []);
      assert.ok(trace.screens.content <= trace.screens.width);
      assert.ok(trace.layoutShift <= 0.10, 'CLS 超出 0.10：' + trace.layoutShift);
    }
    const routes = feasible.actual.sequence.filter(path => path.startsWith('/api/'));
    assert.ok(routes.some(path => path.startsWith('/api/plan')), '请求时序缺少派工方案');
    assert.ok(routes.some(path => path.startsWith('/api/reroute')), '请求时序缺少改道方案');
    return { comparison, split, single, narrow, feasible, blocked };
  } finally {
    await engine?.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  console.log(JSON.stringify(await acceptance(), null, 2));
}
