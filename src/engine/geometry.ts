import {
  MUZZLE_OFFSET,
  SHELL_RADIUS,
  TANK_BOUND_RADIUS,
  TANK_CORNER_RADIUS,
  TANK_HALF_LENGTH,
  TANK_HALF_WIDTH,
  WALL_RADIUS,
} from './rules.ts';
import type {
  BounceTrace,
  CollisionHit,
  Point,
  ReadonlyGameMap,
  TankPose,
  Wall,
} from './types.ts';

export { SHELL_RADIUS, TANK_BOUND_RADIUS, WALL_RADIUS };

const EPS = 1e-6;

export function muzzlePosition(pose: TankPose, offset = MUZZLE_OFFSET): Point {
  return {
    x: pose.x + Math.cos(pose.angle) * offset,
    y: pose.y + Math.sin(pose.angle) * offset,
  };
}

/** Closest point on segment AB to point P, plus squared distance. */
export function closestPointOnSegment(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): { x: number; y: number; distSq: number } {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  let t = 0;
  if (lenSq > EPS) {
    t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
  }
  const cx = x1 + t * dx;
  const cy = y1 + t * dy;
  const ex = px - cx;
  const ey = py - cy;
  return { x: cx, y: cy, distSq: ex * ex + ey * ey };
}

/**
 * Compute contact between a tank's rounded OBB and a single capsule wall.
 * Returns push vector (nx, ny) * depth to separate tank from wall, or null if separated.
 */
function obbWallPush(
  pose: TankPose,
  wall: Wall,
  wallRadius: number
): { nx: number; ny: number; depth: number } | null {
  const cos = Math.cos(pose.angle);
  const sin = Math.sin(pose.angle);

  // Quick AABB broadphase against TANK_BOUND_RADIUS + wallRadius
  const reach = TANK_BOUND_RADIUS + wallRadius + 1;
  const minWx = wall.x1 < wall.x2 ? wall.x1 : wall.x2;
  const maxWx = wall.x1 > wall.x2 ? wall.x1 : wall.x2;
  const minWy = wall.y1 < wall.y2 ? wall.y1 : wall.y2;
  const maxWy = wall.y1 > wall.y2 ? wall.y1 : wall.y2;
  if (
    pose.x + reach < minWx ||
    pose.x - reach > maxWx ||
    pose.y + reach < minWy ||
    pose.y - reach > maxWy
  ) {
    return null;
  }

  // Transform wall endpoints into tank local frame
  const dx1 = wall.x1 - pose.x;
  const dy1 = wall.y1 - pose.y;
  const dx2 = wall.x2 - pose.x;
  const dy2 = wall.y2 - pose.y;

  const ax = dx1 * cos + dy1 * sin;
  const ay = -dx1 * sin + dy1 * cos;
  const bx = dx2 * cos + dy2 * sin;
  const by = -dx2 * sin + dy2 * cos;

  // Inner core half-extents of rounded OBB
  const hx = TANK_HALF_LENGTH - TANK_CORNER_RADIUS;
  const hy = TANK_HALF_WIDTH - TANK_CORNER_RADIUS;
  const rad = TANK_CORNER_RADIUS + wallRadius;

  // Find closest pair of points between segment AB and AABB [-hx, hx] x [-hy, hy]
  // Evaluate candidate parameters t on segment AB: 0, 1, plus intersections/projections with box edges
  const sdx = bx - ax;
  const sdy = by - ay;
  const candidates: number[] = [0, 1];

  if (Math.abs(sdx) > EPS) {
    const t1 = (-hx - ax) / sdx;
    const t2 = (hx - ax) / sdx;
    if (t1 > 0 && t1 < 1) candidates.push(t1);
    if (t2 > 0 && t2 < 1) candidates.push(t2);
  }
  if (Math.abs(sdy) > EPS) {
    const t3 = (-hy - ay) / sdy;
    const t4 = (hy - ay) / sdy;
    if (t3 > 0 && t3 < 1) candidates.push(t3);
    if (t4 > 0 && t4 < 1) candidates.push(t4);
  }

  // Also project all 4 box corners onto segment AB
  const segLenSq = sdx * sdx + sdy * sdy;
  if (segLenSq > EPS) {
    for (const cx of [-hx, hx]) {
      for (const cy of [-hy, hy]) {
        const tc = ((cx - ax) * sdx + (cy - ay) * sdy) / segLenSq;
        if (tc > 0 && tc < 1) candidates.push(tc);
      }
    }
  }

  let bestDistSq = Infinity;
  let bestLx = 0;
  let bestLy = 0;
  let bestPx = 0;
  let bestPy = 0;

  for (let i = 0; i < candidates.length; i++) {
    const t = candidates[i];
    const sx = ax + t * sdx;
    const sy = ay + t * sdy;
    const bxClamped = sx < -hx ? -hx : sx > hx ? hx : sx;
    const byClamped = sy < -hy ? -hy : sy > hy ? hy : sy;
    const ex = bxClamped - sx;
    const ey = byClamped - sy;
    const d2 = ex * ex + ey * ey;
    if (d2 < bestDistSq) {
      bestDistSq = d2;
      bestLx = ex;
      bestLy = ey;
      bestPx = sx;
      bestPy = sy;
    }
  }

  if (bestDistSq >= rad * rad) return null;

  let lnx: number;
  let lny: number;
  let depth: number;

  if (bestDistSq > 1e-10) {
    const d = Math.sqrt(bestDistSq);
    lnx = bestLx / d;
    lny = bestLy / d;
    depth = rad - d;
  } else {
    // Segment penetrates the inner core box: push out along nearest box face or wall normal
    const penLeft = hx + bestPx;
    const penRight = hx - bestPx;
    const penTop = hy + bestPy;
    const penBottom = hy - bestPy;
    const m = Math.min(penLeft, penRight, penTop, penBottom);
    if (m === penLeft) {
      lnx = 1;
      lny = 0;
    } else if (m === penRight) {
      lnx = -1;
      lny = 0;
    } else if (m === penTop) {
      lnx = 0;
      lny = 1;
    } else {
      lnx = 0;
      lny = -1;
    }
    depth = rad + m;
  }

  // Transform push normal back to world frame
  const wnx = lnx * cos - lny * sin;
  const wny = lnx * sin + lny * cos;
  return { nx: wnx, ny: wny, depth };
}

/** Returns true if the tank overlaps any wall in the map. */
export function tankWall(pose: TankPose, map: ReadonlyGameMap): boolean {
  const wr = map.wallRadius;
  for (let i = 0; i < map.walls.length; i++) {
    if (obbWallPush(pose, map.walls[i], wr) !== null) return true;
  }
  return false;
}

/**
 * Resolves tank-wall penetration iteratively and returns whether contact occurred
 * along with the separated pose and aggregate push normal.
 */
export function tankWallContact(
  pose: TankPose,
  map: ReadonlyGameMap
): { hit: boolean; x: number; y: number; normal: Point } {
  let x = pose.x;
  let y = pose.y;
  let anyHit = false;
  let accNx = 0;
  let accNy = 0;
  const wr = map.wallRadius;

  for (let iter = 0; iter < 4; iter++) {
    let moved = false;
    for (let i = 0; i < map.walls.length; i++) {
      const push = obbWallPush({ x, y, angle: pose.angle }, map.walls[i], wr);
      if (push) {
        x += push.nx * (push.depth + 0.01);
        y += push.ny * (push.depth + 0.01);
        accNx += push.nx;
        accNy += push.ny;
        anyHit = true;
        moved = true;
      }
    }
    if (!moved) break;
  }

  // Clamp strictly inside outer arena bounds as hard safeguard
  const margin = TANK_HALF_WIDTH + wr;
  if (x < margin) {
    x = margin;
    anyHit = true;
    accNx += 1;
  } else if (x > map.width - margin) {
    x = map.width - margin;
    anyHit = true;
    accNx -= 1;
  }
  if (y < margin) {
    y = margin;
    anyHit = true;
    accNy += 1;
  } else if (y > map.height - margin) {
    y = map.height - margin;
    anyHit = true;
    accNy -= 1;
  }

  const nLen = Math.hypot(accNx, accNy);
  return {
    hit: anyHit,
    x,
    y,
    normal: nLen > EPS ? { x: accNx / nLen, y: accNy / nLen } : { x: 0, y: 0 },
  };
}

/** Check if two tanks overlap (using conservative circular-capsule test tuned to hull size). */
export function tanksOverlap(a: TankPose, b: TankPose): boolean {
  const minDist = TANK_HALF_WIDTH * 2 + 1.5;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  return dx * dx + dy * dy < minDist * minDist;
}

/** Ray vs circle intersection for endpoint caps of capsule walls. */
function rayCircle(
  ox: number,
  oy: number,
  dx: number,
  dy: number,
  cx: number,
  cy: number,
  r: number,
  maxDist: number
): { dist: number; nx: number; ny: number } | null {
  const fx = ox - cx;
  const fy = oy - cy;
  const b = fx * dx + fy * dy;
  const c = fx * fx + fy * fy - r * r;
  if (c <= 0) {
    // Already overlapping cap; only hit if moving deeper in
    const d = Math.hypot(fx, fy);
    if (d > EPS) {
      const nx = fx / d;
      const ny = fy / d;
      if (dx * nx + dy * ny < -EPS) return { dist: 0, nx, ny };
    }
    return null;
  }
  if (b > 0) return null;
  const disc = b * b - c;
  if (disc < 0) return null;
  const t = -b - Math.sqrt(disc);
  if (t < 0 || t > maxDist) return null;
  const hx = ox + dx * t;
  const hy = oy + dy * t;
  const nx = (hx - cx) / r;
  const ny = (hy - cy) / r;
  if (dx * nx + dy * ny >= 0) return null;
  return { dist: t, nx, ny };
}

/**
 * Continuous circle-vs-capsule raycast against all walls in the map.
 * `dir` must be a unit vector.
 */
export function sweepWall(
  origin: Point,
  dir: Point,
  maxDist: number,
  radius: number,
  map: ReadonlyGameMap
): CollisionHit {
  const ox = origin.x;
  const oy = origin.y;
  const dx = dir.x;
  const dy = dir.y;
  const rad = radius + map.wallRadius;

  let bestDist = maxDist + 1;
  let bestNx = 0;
  let bestNy = 0;
  let bestWall: Wall | undefined;

  for (let i = 0; i < map.walls.length; i++) {
    const w = map.walls[i];
    if (w.horizontal) {
      const wy = w.y1;
      const minX = w.x1 < w.x2 ? w.x1 : w.x2;
      const maxX = w.x1 > w.x2 ? w.x1 : w.x2;

      // Top and bottom flat faces
      if (Math.abs(dy) > EPS) {
        const faceY = dy > 0 ? wy - rad : wy + rad;
        const ny = dy > 0 ? -1 : 1;
        const t = (faceY - oy) / dy;
        if (t >= -EPS && t < bestDist && t <= maxDist) {
          const hx = ox + dx * Math.max(0, t);
          if (hx >= minX && hx <= maxX) {
            bestDist = Math.max(0, t);
            bestNx = 0;
            bestNy = ny;
            bestWall = w;
          }
        }
      }
      // Left and right rounded endcaps
      const c1 = rayCircle(ox, oy, dx, dy, minX, wy, rad, Math.min(maxDist, bestDist));
      if (c1 && c1.dist < bestDist) {
        bestDist = c1.dist;
        bestNx = c1.nx;
        bestNy = c1.ny;
        bestWall = w;
      }
      const c2 = rayCircle(ox, oy, dx, dy, maxX, wy, rad, Math.min(maxDist, bestDist));
      if (c2 && c2.dist < bestDist) {
        bestDist = c2.dist;
        bestNx = c2.nx;
        bestNy = c2.ny;
        bestWall = w;
      }
    } else {
      const wx = w.x1;
      const minY = w.y1 < w.y2 ? w.y1 : w.y2;
      const maxY = w.y1 > w.y2 ? w.y1 : w.y2;

      // Left and right flat faces
      if (Math.abs(dx) > EPS) {
        const faceX = dx > 0 ? wx - rad : wx + rad;
        const nx = dx > 0 ? -1 : 1;
        const t = (faceX - ox) / dx;
        if (t >= -EPS && t < bestDist && t <= maxDist) {
          const hy = oy + dy * Math.max(0, t);
          if (hy >= minY && hy <= maxY) {
            bestDist = Math.max(0, t);
            bestNx = nx;
            bestNy = 0;
            bestWall = w;
          }
        }
      }
      // Top and bottom rounded endcaps
      const c1 = rayCircle(ox, oy, dx, dy, wx, minY, rad, Math.min(maxDist, bestDist));
      if (c1 && c1.dist < bestDist) {
        bestDist = c1.dist;
        bestNx = c1.nx;
        bestNy = c1.ny;
        bestWall = w;
      }
      const c2 = rayCircle(ox, oy, dx, dy, wx, maxY, rad, Math.min(maxDist, bestDist));
      if (c2 && c2.dist < bestDist) {
        bestDist = c2.dist;
        bestNx = c2.nx;
        bestNy = c2.ny;
        bestWall = w;
      }
    }
  }

  if (bestWall && bestDist <= maxDist) {
    return {
      hit: true,
      dist: bestDist,
      point: { x: ox + dx * bestDist, y: oy + dy * bestDist },
      normal: { x: bestNx, y: bestNy },
      wall: bestWall,
    };
  }

  return {
    hit: false,
    dist: maxDist,
    point: { x: ox + dx * maxDist, y: oy + dy * maxDist },
    normal: { x: 0, y: 0 },
  };
}

/**
 * Continuous circle-vs-tank-OBB raycast.
 * `dir` must be a unit vector.
 */
export function sweepTank(
  origin: Point,
  dir: Point,
  maxDist: number,
  radius: number,
  tank: TankPose
): CollisionHit {
  const cos = Math.cos(tank.angle);
  const sin = Math.sin(tank.angle);

  // Transform ray into tank's local coordinates
  const relX = origin.x - tank.x;
  const relY = origin.y - tank.y;
  const ox = relX * cos + relY * sin;
  const oy = -relX * sin + relY * cos;
  const dx = dir.x * cos + dir.y * sin;
  const dy = -dir.x * sin + dir.y * cos;

  const hx = TANK_HALF_LENGTH + radius;
  const hy = TANK_HALF_WIDTH + radius;

  // Quick check if origin is already inside inflated box
  if (Math.abs(ox) <= hx && Math.abs(oy) <= hy) {
    return {
      hit: true,
      dist: 0,
      point: origin,
      normal: { x: -dir.x, y: -dir.y },
    };
  }

  let tMin = 0;
  let tMax = maxDist;
  let hitAxis: 'x' | 'y' = 'x';
  let hitSign = 1;

  if (Math.abs(dx) < EPS) {
    if (ox < -hx || ox > hx) {
      return { hit: false, dist: maxDist, point: { x: origin.x + dir.x * maxDist, y: origin.y + dir.y * maxDist }, normal: { x: 0, y: 0 } };
    }
  } else {
    let tx1 = (-hx - ox) / dx;
    let tx2 = (hx - ox) / dx;
    let sx = -1;
    if (tx1 > tx2) {
      const tmp = tx1;
      tx1 = tx2;
      tx2 = tmp;
      sx = 1;
    }
    if (tx1 > tMin) {
      tMin = tx1;
      hitAxis = 'x';
      hitSign = sx;
    }
    if (tx2 < tMax) tMax = tx2;
    if (tMin > tMax) {
      return { hit: false, dist: maxDist, point: { x: origin.x + dir.x * maxDist, y: origin.y + dir.y * maxDist }, normal: { x: 0, y: 0 } };
    }
  }

  if (Math.abs(dy) < EPS) {
    if (oy < -hy || oy > hy) {
      return { hit: false, dist: maxDist, point: { x: origin.x + dir.x * maxDist, y: origin.y + dir.y * maxDist }, normal: { x: 0, y: 0 } };
    }
  } else {
    let ty1 = (-hy - oy) / dy;
    let ty2 = (hy - oy) / dy;
    let sy = -1;
    if (ty1 > ty2) {
      const tmp = ty1;
      ty1 = ty2;
      ty2 = tmp;
      sy = 1;
    }
    if (ty1 > tMin) {
      tMin = ty1;
      hitAxis = 'y';
      hitSign = sy;
    }
    if (ty2 < tMax) tMax = ty2;
    if (tMin > tMax) {
      return { hit: false, dist: maxDist, point: { x: origin.x + dir.x * maxDist, y: origin.y + dir.y * maxDist }, normal: { x: 0, y: 0 } };
    }
  }

  if (tMin < 0 || tMin > maxDist) {
    return { hit: false, dist: maxDist, point: { x: origin.x + dir.x * maxDist, y: origin.y + dir.y * maxDist }, normal: { x: 0, y: 0 } };
  }

  const lnx = hitAxis === 'x' ? hitSign : 0;
  const lny = hitAxis === 'y' ? hitSign : 0;
  const wnx = lnx * cos - lny * sin;
  const wny = lnx * sin + lny * cos;

  return {
    hit: true,
    dist: tMin,
    point: { x: origin.x + dir.x * tMin, y: origin.y + dir.y * tMin },
    normal: { x: wnx, y: wny },
  };
}

/** Point-in-tank test with extra radius padding (for mine/explosion/instant checks). */
export function pointInTank(point: Point, tank: TankPose, radius = 0): boolean {
  const cos = Math.cos(tank.angle);
  const sin = Math.sin(tank.angle);
  const rx = point.x - tank.x;
  const ry = point.y - tank.y;
  const lx = rx * cos + ry * sin;
  const ly = -rx * sin + ry * cos;
  return (
    Math.abs(lx) <= TANK_HALF_LENGTH + radius &&
    Math.abs(ly) <= TANK_HALF_WIDTH + radius
  );
}

/**
 * Trace a bouncing ray (shell or laser) up to `maxBounces` reflections and `maxDist` total length.
 * Used identically by laser hitscan, trajectory prediction, and AI bank-shot solvers.
 */
export function traceBounces(
  origin: Point,
  angle: number,
  maxBounces: number,
  maxDist: number,
  radius: number,
  map: ReadonlyGameMap
): BounceTrace {
  let cur: Point = { x: origin.x, y: origin.y };
  let dir: Point = { x: Math.cos(angle), y: Math.sin(angle) };
  let remaining = maxDist;
  let bounces = 0;

  const points: Point[] = [cur];
  const segments: {
    from: Point;
    to: Point;
    dir: Point;
    dist: number;
    bounceIndex: number;
  }[] = [];

  for (let b = 0; b <= maxBounces && remaining > 0.05; b++) {
    const hit = sweepWall(cur, dir, remaining, radius, map);
    const to = hit.point;
    const d = hit.dist;
    segments.push({ from: cur, to, dir, dist: d, bounceIndex: b });
    points.push(to);
    remaining -= d;

    if (!hit.hit || b === maxBounces) break;

    bounces++;
    const vn = dir.x * hit.normal.x + dir.y * hit.normal.y;
    let rx = dir.x - 2 * vn * hit.normal.x;
    let ry = dir.y - 2 * vn * hit.normal.y;
    const rLen = Math.hypot(rx, ry);
    if (rLen > EPS) {
      rx /= rLen;
      ry /= rLen;
    }
    // Offset slightly off wall surface along normal to avoid self-reintersection
    cur = {
      x: to.x + hit.normal.x * 0.08,
      y: to.y + hit.normal.y * 0.08,
    };
    dir = { x: rx, y: ry };
  }

  return {
    points,
    segments,
    totalDist: maxDist - Math.max(0, remaining),
    bounces,
  };
}
