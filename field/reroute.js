import { el, field, heading, list, risks, statuses } from './ui.js';

function iso(local) {
  return new Date(local + 'Z').toISOString();
}

function segmentKey(a, b) {
  return [a, b].sort().join(':');
}

function paint(canvas, layout, proposal) {
  const ctx = canvas.getContext('2d', { alpha: false });
  const nodes = new Map([...layout.plots, ...layout.stations].map(row => [row.id, row]));
  ctx.fillStyle = '#e7ebdc';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const scale = Math.min(canvas.width / 420, canvas.height / 190);
  ctx.save();
  ctx.scale(scale, scale);
  const blocked = new Set((proposal?.blocked ?? []).map(row => row.key));
  const served = new Set();
  for (const leg of proposal?.route?.legs ?? []) {
    for (let i = 1; i < leg.path.length; i++) served.add(segmentKey(leg.path[i - 1], leg.path[i]));
  }
  for (const [a, b] of layout.segments) {
    const key = segmentKey(a, b);
    ctx.lineWidth = served.has(key) ? 3 : 2;
    if (blocked.has(key)) {
      ctx.strokeStyle = '#993f32';
      ctx.setLineDash([5, 4]);
    } else if (served.has(key)) {
      ctx.strokeStyle = '#276687';
      ctx.setLineDash([]);
    } else {
      ctx.strokeStyle = '#829481';
      ctx.setLineDash([]);
    }
    ctx.beginPath();
    ctx.moveTo(nodes.get(a).x, nodes.get(a).y);
    ctx.lineTo(nodes.get(b).x, nodes.get(b).y);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.font = '12px sans-serif';
  for (const [id, row] of nodes) {
    ctx.fillStyle = id === proposal?.node ? '#993f32' : '#2c5873';
    ctx.beginPath();
    ctx.arc(row.x, row.y, id === proposal?.node ? 8 : 5, 0, Math.PI * 2);
    ctx.fill();
    if (id === proposal?.node) {
      ctx.strokeStyle = '#11251f';
      ctx.lineWidth = 2;
      ctx.stroke();
    }
    ctx.fillStyle = '#1c302a';
    ctx.fillText(row.name, row.x - 8, row.y + 19);
  }
  ctx.restore();
}

function legText(leg, names) {
  return leg.path.map(site => names.get(site)).join(' → ') + ' · ' + leg.minutes + ' 分钟';
}

export async function render({ read, write, query, report, refresh }) {
  const [{ order, at }, layout] = await Promise.all([
    read('reroute', { order: query.get('order') }), read('layout'),
  ]);
  const names = new Map([...layout.stations, ...layout.plots].map(row => [row.id, row.name]));
  const priorBlocked = new Set(order.reroutes?.at(-1)?.blocked ?? order.halt?.blocked ?? []);
  const node = el('select', { name: 'node' },
    [...layout.stations, ...layout.plots].map(row => el('option', {
      value: row.id, selected: row.id === (query.get('node') ?? order.station),
    }, row.name)));
  const stamp = el('input', { name: 'at', type: 'datetime-local', step: '0.001',
    value: at.slice(0, 23), required: true });
  const note = el('input', { name: 'note', maxlength: 160, required: true,
    value: order.reroutes?.at(-1)?.note ?? order.halt?.note ?? '' });
  const roadRows = layout.segments.map(([a, b, minutes, slope]) => {
    const key = segmentKey(a, b);
    const box = el('input', { type: 'checkbox', name: 'blocked', value: key, checked: priorBlocked.has(key) });
    return { key, box, row: el('label', { class: 'check' }, box,
      el('span', {}, names.get(a) + '—' + names.get(b) + ' · ' + minutes + ' 分钟 · 坡度 ' + slope)) };
  });
  const priorProgress = new Map((order.progress ?? []).map(row => [row.id, row.liters]));
  const stopRows = order.picks.map(pick => {
    const done = el('input', { type: 'checkbox', name: 'done-' + pick.id, checked: priorProgress.has(pick.id) });
    const liters = el('input', { type: 'number', name: 'liters-' + pick.id, min: 0,
      max: pick.liters, value: priorProgress.get(pick.id) ?? pick.liters, required: true });
    return { id: pick.id, done, liters, card: el('fieldset', { class: 'stop', 'data-pick': pick.id },
      el('legend', {}, pick.name + ' · 预留 ' + pick.liters + ' 升 · 巡查 #' + pick.basis),
      el('label', { class: 'check' }, done, el('span', {}, '该停靠点已办完')),
      field('已实浇（升）', liters)) };
  });
  const map = el('canvas', { class: 'chart', width: 840, height: 300,
    'aria-label': '封路与改道证据图' });
  paint(map, layout, null);
  const panel = el('section', { class: 'card', 'data-proposal': '' },
    el('p', { class: 'muted' }, '填写现场节点、封路路段和已办完停靠点后核对方案。'));

  function gather() {
    const blocked = roadRows.filter(item => item.box.checked).map(item => item.key);
    const completed = stopRows.filter(item => item.done.checked)
      .map(item => ({ id: item.id, liters: Number(item.liters.value) }));
    return {
      params: {
        order: order.id, node: node.value, blocked: blocked.join(','),
        completed: completed.map(item => item.id + ':' + item.liters).join(';'),
        at: iso(stamp.value), note: note.value,
      },
      payload: {
        id: order.id, node: node.value, blocked, completed,
        at: iso(stamp.value), note: note.value,
      },
    };
  }

  const form = el('form', { class: 'card', onsubmit: async event => {
    event.preventDefault();
    try {
      const { params } = gather();
      const result = await read('reroute', params);
      show(result.proposal);
    } catch (error) {
      report(error.message, true);
    }
  } }, el('h2', {}, '现场封路与停靠点'),
    field('当前所在路网节点', node), field('封路确认时间（UTC）', stamp),
    el('div', { class: 'stack' }, el('h3', {}, '不能继续走的路段'), ...roadRows.map(item => item.row)),
    el('div', { class: 'stack' }, el('h3', {}, '已经办完的停靠点'), ...stopRows.map(item => item.card)),
    field('现场说明', note),
    el('button', { type: 'submit' }, '核对改道方案'));

  function show(proposal) {
    paint(map, layout, proposal);
    const { payload } = gather();
    const post = async action => write(action, { ...payload, stamp: proposal.stamp });
    const terminal = proposal.stops.at(-1);
    const banner = proposal.feasible
      ? el('p', { class: 'ok', 'data-feasible': 'true' }, '可按当前班次返回 · 止点 ' +
          (terminal ? names.get(terminal.id) : names.get(proposal.node)) +
          ' · 往返 ' + proposal.route.minutes + ' 分钟')
      : el('p', { class: 'warning', 'data-feasible': 'false', role: 'alert' },
          '没有合规返程，必须停止继续派水：' +
          (proposal.reason === 'no-return' ? '封路后无法推车回水站' : '余下停靠点超出班次往返时限') +
          '。以下余量应交回水站重新安排，界面不会承诺继续出水。');
    const confirm = proposal.feasible
      ? el('button', { type: 'button', onclick: async () => {
          confirm.disabled = true;
          try { await post('reroute'); refresh(); }
          catch (error) { report(error.message, true); confirm.disabled = false; }
        } }, '确认改道并继续派水')
      : el('button', { type: 'button', class: 'secondary', onclick: async () => {
          confirm.disabled = true;
          try { await post('halt'); refresh(); }
          catch (error) { report(error.message, true); confirm.disabled = false; }
        } }, '确认停止继续派水');
    panel.dataset.proposal = proposal.feasible ? 'feasible' : 'halt';
    panel.replaceChildren(banner,
      list('改道后继续服务的样地', proposal.stops.map(pick => el('span', { 'data-serve': pick.id },
        pick.name + ' · ' + pick.liters + ' 升')), '没有可继续服务的样地。'),
      list('湿度新证据：原定服务已无必要', proposal.unneeded.map(row =>
        el('span', { 'data-unneeded': row.id }, names.get(row.id) + ' · ' + risks[row.reason] +
          (row.basis ? ' · 巡查 #' + row.basis : ''))), '原定服务仍有必要。'),
      list('班次内无法服务的余下样地', proposal.unreachable.map(row =>
        el('span', { 'data-unreachable': row.id }, names.get(row.id) + ' · ' +
          (row.reason === 'no-return' ? '无合规返程' : '超出班次时限'))), '余下样地均可服务。'),
      list('返程走行路段', (proposal.route?.legs ?? []).map(leg =>
        el('span', {}, legText(leg, names))), '无可用推车返程路线。'),
      confirm);
  }

  const original = list('原定走法与签发依据', order.route.legs.map(leg =>
    el('span', {}, legText(leg, names))), '暂无路线。');
  const historyCard = order.reroutes?.length ? list('历次改道记录', order.reroutes.map((change, index) =>
    el('span', { 'data-reroute': index }, change.at.replace('T', ' ').slice(0, 16) + ' UTC · 节点 ' +
      names.get(change.node) + ' · 封路 ' + change.blocked.join('、') +
      ' · 续派 ' + (change.stops.map(id => names.get(id)).join('、') || '无')))) : null;
  const haltCard = order.halt ? el('section', { class: 'card', 'data-halt': order.id },
    el('h2', {}, '已停止派水 · ' + statuses.halted),
    el('p', {}, '节点 ' + names.get(order.halt.node) + ' · ' + order.halt.note),
    order.status === 'halted' ? el('form', { onsubmit: async event => {
      event.preventDefault();
      const input = event.currentTarget.querySelector('input');
      try {
        await write('turnin', { id: order.id, note: input.value });
        refresh();
      } catch (error) { report(error.message, true); }
    } }, field('回站说明', el('input', { maxlength: 160, required: true, value: '人车安全回站，余水退回' })),
      el('button', { type: 'submit' }, '登记回站退水')) :
      el('p', {}, '回站说明：' + order.returnNote)) : null;
  return [heading('推车改道', '派工 #' + order.id + ' · ' + order.crew + ' · ' + statuses[order.status]),
    el('a', { href: '/?view=ledger' }, '返回作业台账'),
    el('div', { class: 'columns' }, form,
      el('div', { class: 'stack' }, original, historyCard, haltCard,
        el('section', { class: 'card' }, el('h2', {}, '地图证据'), map), panel))];
}
