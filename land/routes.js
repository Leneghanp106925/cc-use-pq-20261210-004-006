import { segments, station, plot } from './plots.js';

export const cart = Object.freeze({ grade: 38, tourMinutes: 90 });
export const foot = Object.freeze({ grade: 100, tourMinutes: 130 });

export function segmentKey(a, b) {
  return [a, b].sort().join(':');
}

export function segmentList() {
  return segments.map(([a, b, minutes, slope]) => ({ key: segmentKey(a, b), a, b, minutes, slope }));
}

export function shortest(origin, destination, { grade = cart.grade, blocked = [] } = {}) {
  const excluded = new Set(blocked);
  const nodes = new Set(segments.flatMap(([a, b]) => [a, b]));
  if (!nodes.has(origin) || !nodes.has(destination)) return null;
  const minutes = new Map([[origin, 0]]);
  const previous = new Map();
  while (nodes.size) {
    const at = [...nodes].filter(name => minutes.has(name))
      .sort((a, b) => minutes.get(a) - minutes.get(b) || a.localeCompare(b))[0];
    if (at === undefined) return null;
    if (at === destination) {
      const path = [at];
      while (previous.has(path.at(-1))) path.push(previous.get(path.at(-1)));
      return { minutes: minutes.get(at), path: path.reverse() };
    }
    nodes.delete(at);
    for (const [a, b, cost, slope] of segments) {
      const other = a === at ? b : b === at ? a : undefined;
      const key = segmentKey(a, b);
      if (!nodes.has(other) || slope > grade || excluded.has(key)) continue;
      const sum = minutes.get(at) + cost;
      if (sum < (minutes.get(other) ?? Infinity)) {
        minutes.set(other, sum);
        previous.set(other, at);
      }
    }
  }
  return null;
}

export function routeBetween(nodes, limits = cart, blocked = []) {
  if (nodes.length < 2) return null;
  const legs = [];
  for (let index = 1; index < nodes.length; index++) {
    const leg = shortest(nodes[index - 1], nodes[index], { ...limits, blocked });
    if (!leg) return null;
    legs.push({ from: nodes[index - 1], to: nodes[index], ...leg });
  }
  const minutes = legs.reduce((sum, leg) => sum + leg.minutes, 0);
  return { minutes, legs, feasible: minutes <= limits.tourMinutes };
}

export function dispatchRoute(base, stops, limits = cart) {
  if (!station(base) || !stops.length || stops.some(site => !plot(site))) return null;
  if (new Set(stops).size !== stops.length) return null;
  const route = routeBetween([base, ...stops, base], limits);
  return route;
}

export function insertion(base, current, id) {
  return Array.from({ length: current.length + 1 }, (_, index) => {
    const stops = [...current.slice(0, index), id, ...current.slice(index)];
    return { stops, route: dispatchRoute(base, stops) };
  }).filter(candidate => candidate.route?.feasible)
    .sort((a, b) => a.route.minutes - b.route.minutes || a.stops.join(',').localeCompare(b.stops.join(',')))[0];
}

// 在现场节点接续原派工：沿原派工次序逐站插入，剔除已办完和已无必要的样地，
// 终点必须能在班次内回到原水站；找不到合规返程时返回 feasible=false。
export function continuation(base, node, stops, limits = cart, blocked = []) {
  if (!station(base) || !plot(node) && !station(node) || !Array.isArray(stops) ||
      new Set(stops).size !== stops.length || stops.some(site => !plot(site))) return null;
  const blockedSet = new Set(blocked);
  const valid = blocked.every(key => segmentList().some(row => row.key === key));
  if (!valid) return null;
  const home = shortest(node, base, { ...limits, blocked });
  if (!home) return { feasible: false, reason: 'no-return', stops: [], route: null, home: null };
  const kept = [];
  let route = routeBetween([node, base], limits, blocked);
  for (const site of stops) {
    let chosen;
    for (let index = 0; index <= kept.length; index++) {
      const candidate = [...kept.slice(0, index), site, ...kept.slice(index)];
      const next = routeBetween([node, ...candidate, base], limits, blocked);
      if (next?.feasible && (!chosen || next.minutes < chosen.route.minutes ||
          next.minutes === chosen.route.minutes &&
          candidate.join(',').localeCompare(chosen.stops.join(',')) < 0)) {
        chosen = { stops: candidate, route: next };
      }
    }
    if (chosen) {
      kept.splice(0, kept.length, ...chosen.stops);
      route = chosen.route;
    }
  }
  return { feasible: route.feasible, stops: kept, route, home,
    reason: route.feasible ? null : (kept.length ? 'tour' : 'no-return') };
}
