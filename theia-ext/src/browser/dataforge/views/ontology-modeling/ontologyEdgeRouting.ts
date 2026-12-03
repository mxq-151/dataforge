/**
 * 本体图连线走线：默认直线；直线被节点挡住时，改用一条从弦中点沿法线偏移的二次曲线绕开。
 * 只输出直线与光滑二次曲线（不做折线绕行），并通过采样检查保证曲线不穿过任何节点。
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
  /** SVG path，直线或光滑二次曲线。 */
  path: string;
  /** 标签锚点（已从连线法线方向偏移，避免压在线上）。 */
  labelX: number;
  labelY: number;
  /** 路径关键点（起点 / 控制点 / 终点），便于调试或二次处理。 */
  points: RoutePoint[];
}

export interface RouteEdgeOptions {
  /** 障碍物外扩距离，给连线留出视觉间隙。 */
  padding?: number;
}

const EPSILON = 0.01;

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

const isVisible = (start: RoutePoint, end: RoutePoint, obstacles: RouteRect[]): boolean => {
  for (const obstacle of obstacles) {
    if (segmentHitsRect(start, end, obstacle)) {
      return false;
    }
  }
  return true;
};

const quadraticPoint = (start: RoutePoint, control: RoutePoint, end: RoutePoint, ratio: number): RoutePoint => {
  const inverse = 1 - ratio;
  return {
    x: inverse * inverse * start.x + 2 * inverse * ratio * control.x + ratio * ratio * end.x,
    y: inverse * inverse * start.y + 2 * inverse * ratio * control.y + ratio * ratio * end.y
  };
};

/** 曲线采样命中的障碍数量（0 = 完全绕开所有节点）。 */
const quadraticHits = (start: RoutePoint, control: RoutePoint, end: RoutePoint, obstacles: RouteRect[]): number => {
  let hits = 0;
  for (let index = 1; index < 33; index += 1) {
    const point = quadraticPoint(start, control, end, index / 33);
    if (obstacles.some(rect => containsPoint(rect, point))) {
      hits += 1;
    }
  }
  return hits;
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

/** 控制点相对弦中点的法向偏移档位（像素）：先小弯，逐档加大，同档先右后左。 */
const CONTROL_OFFSETS = [32, 72, 128, 200, 290, 400, 540];

/**
 * 计算一条从 source 到 target 的连线。
 *
 * 默认直线；直线被节点挡住时，用单条二次曲线绕开（光滑、不穿节点）：
 * 控制点位于弦中点法线方向，先小弯后大弯、同档先右后左逐档尝试。
 * 极端拥挤、所有档位都放不下时，退回命中最少的一档曲线，始终不做折线绕行。
 */
export function routeEdge(
  source: RouteRect,
  target: RouteRect,
  obstacles: RouteRect[],
  options: RouteEdgeOptions = {}
): RoutedEdgeGeometry {
  const padding = options.padding ?? 10;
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

  let fallback: RoutedEdgeGeometry | null = null;
  let fallbackHits = Number.POSITIVE_INFINITY;
  for (const offset of CONTROL_OFFSETS) {
    for (const side of [1, -1]) {
      const control = {
        x: middle.x + normal.x * offset * side,
        y: middle.y + normal.y * offset * side
      };
      const start = rectAnchor(source, control);
      const end = rectAnchor(target, control);
      const hits = quadraticHits(start, control, end, inflated);
      if (hits === 0) {
        return curveGeometry(source, target, control);
      }
      if (hits < fallbackHits) {
        fallbackHits = hits;
        fallback = curveGeometry(source, target, control);
      }
    }
  }

  // 极端拥挤时所有档位都被挡：退回命中最少的一档，仍保持光滑曲线。
  return fallback ?? straightGeometry(straightStart, straightEnd);
}
