import type { Point, ReadonlyGameMap } from './types.ts';

export interface GridCell {
  readonly col: number;
  readonly row: number;
}

export function cellAt(point: Point, map: ReadonlyGameMap): GridCell {
  const col = Math.max(0, Math.min(map.cols - 1, Math.floor(point.x / map.cell)));
  const row = Math.max(0, Math.min(map.rows - 1, Math.floor(point.y / map.cell)));
  return { col, row };
}

export function cellCenter(col: number, row: number, map: ReadonlyGameMap): Point {
  return {
    x: (col + 0.5) * map.cell,
    y: (row + 0.5) * map.cell,
  };
}

export function neighbors(col: number, row: number, map: ReadonlyGameMap): GridCell[] {
  const out: GridCell[] = [];
  // Up
  if (row > 0 && !map.hWalls[row][col]) out.push({ col, row: row - 1 });
  // Down
  if (row + 1 < map.rows && !map.hWalls[row + 1][col]) out.push({ col, row: row + 1 });
  // Left
  if (col > 0 && !map.vWalls[row][col]) out.push({ col: col - 1, row });
  // Right
  if (col + 1 < map.cols && !map.vWalls[row][col + 1]) out.push({ col: col + 1, row });
  return out;
}

const bfsFieldCache = new WeakMap<ReadonlyGameMap, Map<number, Int16Array>>();

/**
 * Fast BFS shortest-path distance grid from a target cell to every cell in the 20x10 maze.
 * Cached per immutable map instance via WeakMap (zero leaks, O(1) repeat queries!).
 * Returns Int16Array of length rows*cols where dist[row*cols + col] is step count (-1 if unreachable).
 */
export function bfsDistanceField(target: GridCell, map: ReadonlyGameMap): Int16Array {
  let mapCache = bfsFieldCache.get(map);
  if (!mapCache) {
    mapCache = new Map<number, Int16Array>();
    bfsFieldCache.set(map, mapCache);
  }
  const startIdx = target.row * map.cols + target.col;
  const cached = mapCache.get(startIdx);
  if (cached) return cached;

  const total = map.cols * map.rows;
  const dist = new Int16Array(total);
  dist.fill(-1);

  const qCol = new Int16Array(total);
  const qRow = new Int16Array(total);
  let head = 0;
  let tail = 0;

  dist[startIdx] = 0;
  qCol[tail] = target.col;
  qRow[tail] = target.row;
  tail++;

  while (head < tail) {
    const c = qCol[head];
    const r = qRow[head];
    head++;
    const nextDist = dist[r * map.cols + c] + 1;

    // Up
    if (r > 0 && !map.hWalls[r][c]) {
      const idx = (r - 1) * map.cols + c;
      if (dist[idx] === -1) {
        dist[idx] = nextDist;
        qCol[tail] = c;
        qRow[tail] = r - 1;
        tail++;
      }
    }
    // Down
    if (r + 1 < map.rows && !map.hWalls[r + 1][c]) {
      const idx = (r + 1) * map.cols + c;
      if (dist[idx] === -1) {
        dist[idx] = nextDist;
        qCol[tail] = c;
        qRow[tail] = r + 1;
        tail++;
      }
    }
    // Left
    if (c > 0 && !map.vWalls[r][c]) {
      const idx = r * map.cols + (c - 1);
      if (dist[idx] === -1) {
        dist[idx] = nextDist;
        qCol[tail] = c - 1;
        qRow[tail] = r;
        tail++;
      }
    }
    // Right
    if (c + 1 < map.cols && !map.vWalls[r][c + 1]) {
      const idx = r * map.cols + (c + 1);
      if (dist[idx] === -1) {
        dist[idx] = nextDist;
        qCol[tail] = c + 1;
        qRow[tail] = r;
        tail++;
      }
    }
  }

  mapCache.set(startIdx, dist);
  return dist;
}

/** Extract cell-by-cell shortest path from `from` to `to` (inclusive). */
export function bfsPath(from: GridCell, to: GridCell, map: ReadonlyGameMap): GridCell[] {
  const field = bfsDistanceField(to, map);
  let cur = from;
  const startD = field[cur.row * map.cols + cur.col];
  if (startD < 0) return [from];

  const path: GridCell[] = [cur];
  let curD = startD;
  while (curD > 0) {
    const nbs = neighbors(cur.col, cur.row, map);
    let nextCell: GridCell | null = null;
    for (const nb of nbs) {
      if (field[nb.row * map.cols + nb.col] === curD - 1) {
        nextCell = nb;
        break;
      }
    }
    if (!nextCell) break;
    path.push(nextCell);
    cur = nextCell;
    curD--;
  }
  return path;
}
