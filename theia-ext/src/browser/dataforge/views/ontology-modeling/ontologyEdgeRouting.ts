/**
 * 本体图连线走线：直线穿节点时，用节点四角的可见性图找一条绕行折线，再把折角圆滑成曲线。
 * 画布与报告视图共用，保证两处连线行为一致。
 */

export interface RoutePoint {
  x: number;
  y: number;
}

export interface RouteRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RoutedEdgeGeometry {
  /** SVG path，已包含绕行与圆角。 */
  path: string;
  /** 标签锚点（已从连线法线方向偏移，避免压在线上）。 */
  labelX: number;
  labelY: number;
  /** 折线路径点，便于调试或二次处理。 */
  points: RoutePoint[];
}

export interface RouteEdgeOptions {
  /** 障碍物外扩距离，给连线留出视觉间隙。 */
  padding?: number;
  /** 兜底绕行折线的折角圆滑半径。 */
  cornerRadius?: number;
}

const EPSILON = 0.01;

const distance = (left: RoutePoint, right: RoutePoint): number => Math.hypot(right.x - left.x, right.y - left.y);

/** 求节点边框上朝向目标点的锚点。 */
export function rectAnchor(rect: RouteRect, target: RoutePoint): RoutePoint {
  const centerX = rect.x + rect.width / 2;
  const centerY = rect.y + rect.height / 2;
  const dx = target.x - centerX;
  const dy = target.y - centerY;
  if (dx === 0 && dy === 0) {
    return { x: centerX, y: centerY };
  }
  const scaleX = dx === 0 ? Number.POSITIVE_INFINITY : rect.width / 2 / Math.abs(dx);
  const scaleY = dy === 0 ? Number.POSITIVE_INFINITY : rect.height / 2 / Math.abs(dy);
  const scale = Math.min(scaleX, scaleY);
  return { x: centerX + dx * scale, y: centerY + dy * scale };
}

const inflate = (rect: RouteRect, padding: number): RouteRect => ({
  x: rect.x - padding,
  y: rect.y - padding,
  width: rect.width + padding * 2,
  height: rect.height + padding * 2
});

const containsPoint = (rect: RouteRect, point: RoutePoint): boolean =>
  point.x > rect.x + 0.5 &&
  point.x < rect.x + rect.width - 0.5 &&
  point.y > rect.y + 0.5 &&
  point.y < rect.y + rect.height - 0.5;

/** Liang-Barsky：线段是否穿过矩形内部（擦边不算）。 */
const segmentHitsRect = (start: RoutePoint, end: RoutePoint, rect: RouteRect): boolean => {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  let enter = 0;
  let exit = 1;
  const p = [-dx, dx, -dy, dy];
  const q = [start.x - rect.x, rect.x + rect.width - start.x, start.y - rect.y, rect.y + rect.height - start.y];
  for (let index = 0; index < 4; index += 1) {
    if (Math.abs(p[index]) < EPSILON) {
      if (q[index] < 0) {
        return false;
      }
      continue;
    }
    const ratio = q[index] / p[index];
    if (p[index] < 0) {
      enter = Math.max(enter, ratio);
    } else {
      exit = Math.min(exit, ratio);
    }
    if (enter > exit) {
      return false;
    }
  }
  return exit - enter > 0.001;
};

const cornersOf = (rect: RouteRect): RoutePoint[] => [
  { x: rect.x, y: rect.y },
  { x: rect.x + rect.width, y: rect.y },
  { x: rect.x + rect.width, y: rect.y + rect.height },
  { x: rect.x, y: rect.y + rect.height }
];

const isVisible = (start: RoutePoint, end: RoutePoint, obstacles: RouteRect[]): boolean => {
  for (const obstacle of obstacles) {
    if (segmentHitsRect(start, end, obstacle)) {
      return false;
    }
  }
  return true;
};

const dedupe = (points: RoutePoint[]): RoutePoint[] => {
  const result: RoutePoint[] = [];
  points.forEach(point => {
    if (!result.some(item => Math.abs(item.x - point.x) < 0.5 && Math.abs(item.y - point.y) < 0.5)) {
      result.push(point);
    }
  });
  return result;
};

/** 可见性图 + Dijkstra：返回起点到终点的最短绕行折线。 */
const findDetour = (start: RoutePoint, end: RoutePoint, obstacles: RouteRect[]): RoutePoint[] | null => {
  const candidates = dedupe([start, end, ...obstacles.flatMap(cornersOf)]);
  const startIndex = candidates.findIndex(point => Math.abs(point.x - start.x) < 0.01 && Math.abs(point.y - start.y) < 0.01);
  const endIndex = candidates.findIndex(point => Math.abs(point.x - end.x) < 0.01 && Math.abs(point.y - end.y) < 0.01);
  if (startIndex < 0 || endIndex < 0) {
    return null;
  }

  const count = candidates.length;
  const dist = new Array<number>(count).fill(Number.POSITIVE_INFINITY);
  const previous = new Array<number>(count).fill(-1);
  const visited = new Array<boolean>(count).fill(false);
  dist[startIndex] = 0;

  for (let iteration = 0; iteration < count; iteration += 1) {
    let current = -1;
    let best = Number.POSITIVE_INFINITY;
    for (let index = 0; index < count; index += 1) {
      if (!visited[index] && dist[index] < best) {
        best = dist[index];
        current = index;
      }
    }
    if (current < 0 || current === endIndex) {
      break;
    }
    visited[current] = true;
    for (let next = 0; next < count; next += 1) {
      if (visited[next] || next === current) {
        continue;
      }
      if (!isVisible(candidates[current], candidates[next], obstacles)) {
        continue;
      }
      const nextDistance = dist[current] + distance(candidates[current], candidates[next]);
      if (nextDistance < dist[next]) {
        dist[next] = nextDistance;
        previous[next] = current;
      }
    }
  }

  if (previous[endIndex] < 0) {
    return null;
  }
  const path: RoutePoint[] = [];
  let cursor = endIndex;
  while (cursor >= 0) {
    path.push(candidates[cursor]);
    cursor = previous[cursor];
  }
  path.reverse();
  return path;
};

const roundedPath = (points: RoutePoint[], radius: number): string => {
  if (points.length <= 2) {
    const [first, last] = points;
    return first && last ? `M ${first.x} ${first.y} L ${last.x} ${last.y}` : '';
  }
  let path = `M ${points[0].x} ${points[0].y}`;
  for (let index = 1; index < points.length - 1; index += 1) {
    const previous = points[index - 1];
    const current = points[index];
    const next = points[index + 1];
    const beforeLength = distance(previous, current);
    const afterLength = distance(current, next);
    const cut = Math.min(radius, beforeLength / 2, afterLength / 2);
    const before = {
      x: current.x + ((previous.x - current.x) / (beforeLength || 1)) * cut,
      y: current.y + ((previous.y - current.y) / (beforeLength || 1)) * cut
    };
    const after = {
      x: current.x + ((next.x - current.x) / (afterLength || 1)) * cut,
      y: current.y + ((next.y - current.y) / (afterLength || 1)) * cut
    };
    path += ` L ${before.x} ${before.y} Q ${current.x} ${current.y} ${after.x} ${after.y}`;
  }
  const last = points[points.length - 1];
  return `${path} L ${last.x} ${last.y}`;
};

/** 折线中点 + 法线偏移，作为标签位置。 */
const labelPoint = (points: RoutePoint[], offset: number): RoutePoint => {
  if (points.length < 2) {
    return points[0] ?? { x: 0, y: 0 };
  }
  const lengths: number[] = [];
  let total = 0;
  for (let index = 1; index < points.length; index += 1) {
    const length = distance(points[index - 1], points[index]);
    lengths.push(length);
    total += length;
  }
  let remaining = total / 2;
  for (let index = 0; index < lengths.length; index += 1) {
    if (remaining <= lengths[index] || index === lengths.length - 1) {
      const start = points[index];
      const end = points[index + 1];
      const length = lengths[index] || 1;
      const ratio = Math.min(1, Math.max(0, remaining / length));
      const x = start.x + (end.x - start.x) * ratio;
      const y = start.y + (end.y - start.y) * ratio;
      const normalX = -(end.y - start.y) / length;
      const normalY = (end.x - start.x) / length;
      return { x: x + normalX * offset, y: y + normalY * offset };
    }
    remaining -= lengths[index];
  }
  return points[0];
};

/**
 * 参考页的曲率档位：默认直线；只有被节点挡住时才使用二次曲线，
 * 且同一方向优先向右侧弯，曲率只取固定档位，避免每条边各弯各的。
 */
const CURVE_STEPS = [0.12, 0.22, 0.34, 0.48, 0.64, 0.82, 1];

const quadraticPoint = (start: RoutePoint, control: RoutePoint, end: RoutePoint, ratio: number): RoutePoint => {
  const inverse = 1 - ratio;
  return {
    x: inverse * inverse * start.x + 2 * inverse * ratio * control.x + ratio * ratio * end.x,
    y: inverse * inverse * start.y + 2 * inverse * ratio * control.y + ratio * ratio * end.y
  };
};

const quadraticHits = (
  start: RoutePoint,
  control: RoutePoint,
  end: RoutePoint,
  obstacles: RouteRect[]
): boolean => {
  for (let index = 1; index < 33; index += 1) {
    const point = quadraticPoint(start, control, end, index / 33);
    if (obstacles.some(rect => containsPoint(rect, point))) {
      return true;
    }
  }
  return false;
};

const straightGeometry = (start: RoutePoint, end: RoutePoint): RoutedEdgeGeometry => {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy) || 1;
  const normal = { x: -dy / length, y: dx / length };
  return {
    path: `M ${start.x} ${start.y} L ${end.x} ${end.y}`,
    labelX: (start.x + end.x) / 2 + normal.x * 9,
    labelY: (start.y + end.y) / 2 + normal.y * 9,
    points: [start, end]
  };
};

const curveGeometry = (source: RouteRect, target: RouteRect, control: RoutePoint): RoutedEdgeGeometry => {
  const start = rectAnchor(source, control);
  const end = rectAnchor(target, control);
  const middle = quadraticPoint(start, control, end, 0.5);
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy) || 1;
  const normal = { x: -dy / length, y: dx / length };
  return {
    path: `M ${start.x} ${start.y} Q ${control.x} ${control.y} ${end.x} ${end.y}`,
    labelX: middle.x + normal.x * 9,
    labelY: middle.y + normal.y * 9,
    points: [start, control, end]
  };
};

/**
 * 计算一条从 source 到 target 的连线。
 *
 * 观感对齐参考页：默认直线；直线穿过节点时，用单条二次曲线绕开。
 * 控制点位于弦中点法线方向，优先向行进方向右侧弯，曲率取固定档位；
 * 只有右侧各档都放不下时才镜像到左侧。极端情况下才退回折线兜底。
 */
export function routeEdge(
  source: RouteRect,
  target: RouteRect,
  obstacles: RouteRect[],
  options: RouteEdgeOptions = {}
): RoutedEdgeGeometry {
  const padding = options.padding ?? 10;
  const cornerRadius = options.cornerRadius ?? 18;
  const sourceCenter = { x: source.x + source.width / 2, y: source.y + source.height / 2 };
  const targetCenter = { x: target.x + target.width / 2, y: target.y + target.height / 2 };
  const straightStart = rectAnchor(source, targetCenter);
  const straightEnd = rectAnchor(target, sourceCenter);
  const inflated = obstacles.map(rect => inflate(rect, padding));

  if (isVisible(straightStart, straightEnd, inflated)) {
    return straightGeometry(straightStart, straightEnd);
  }

  const dx = targetCenter.x - sourceCenter.x;
  const dy = targetCenter.y - sourceCenter.y;
  const length = Math.hypot(dx, dy) || 1;
  const normal = { x: -dy / length, y: dx / length };
  const middle = {
    x: (sourceCenter.x + targetCenter.x) / 2,
    y: (sourceCenter.y + targetCenter.y) / 2
  };
  for (const side of [1, -1]) {
    for (const step of CURVE_STEPS) {
      const control = {
        x: middle.x + normal.x * length * step * side,
        y: middle.y + normal.y * length * step * side
      };
      const start = rectAnchor(source, control);
      const end = rectAnchor(target, control);
      if (!quadraticHits(start, control, end, inflated)) {
        return curveGeometry(source, target, control);
      }
    }
  }

  // 单条曲线仍放不下时，才使用可见性图绕行，并把折角圆滑成光滑曲线。
  // 绕行障碍比圆角半径多留一段间隙，避免圆角向内切进节点。
  const detourClearance = padding + cornerRadius + 2;
  let detour: RoutePoint[] | null = null;
  for (const clearance of [detourClearance, detourClearance * 2, detourClearance * 3]) {
    detour = findDetour(
      straightStart,
      straightEnd,
      obstacles.map(rect => inflate(rect, clearance))
    );
    if (detour && detour.length >= 2) {
      break;
    }
  }
  if (!detour || detour.length < 2) {
    return straightGeometry(straightStart, straightEnd);
  }
  const label = labelPoint(detour, 9);
  return {
    path: roundedPath(detour, cornerRadius),
    labelX: label.x,
    labelY: label.y,
    points: detour
  };
}
