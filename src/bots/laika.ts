import { AbstractPlayer } from '../sdk/abstract-player.ts';
import {
  CONTEST_PROFILE,
  MUZZLE_OFFSET,
  SHELL_RADIUS,
  TANK_BOUND_RADIUS,
  WEAPONS,
} from '../engine/rules.ts';
import {
  closestPointOnSegment,
  muzzlePosition,
  sweepTank,
  sweepWall,
  tankWall,
  tankWallContact,
  traceBounces,
} from '../engine/geometry.ts';
import { angleDiff, bearing, clamp, distance, wrapAngle } from '../engine/math.ts';
import { bfsDistanceField, bfsPath, cellAt, cellCenter } from '../engine/queries.ts';
import type { BotContext, BotDebugInfo, Decision, Point, Tank } from '../engine/types.ts';

/**
 * Built-in Boss: Laika — "The Mirror-Hound"
 *
 * Pure-geometry, zero-bloat 3-law predator AI with an unmistakable Cobra-Hound style:
 *   1. Reflex Sidestep : Looks ahead along real bouncing bullet paths & armed mines,
 *                        integrating 3-step curved wall-sliding arcs to sidestep lethal threats
 *                        (stays active even during the 2s post-kill victory grace window!).
 *   2. Snap-Bank & Peel: Scans direct + 1~2 bounce bank-shots (up to 6 with Laser) with lead
 *                        prediction and strict self-hit rejection; snaps turret like a cobra
 *                        and immediately triggers a diagonal Cobra Recoil-Step off the line of fire.
 *   3. Corner-Cut Stalk: Relentless BFS pursuit with line-of-sight string-pulling so Laika
 *                        glides diagonally around corners at full speed and grabs nearby powerups.
 */
export class LaikaBot extends AbstractPlayer {
  private lastShotTick = -999;
  private recoilUntilTick = -999;
  private recoilTurn = 1;
  private staggerSlot = 0;
  private prevFireSent = false;

  constructor(id = 'laika', name = 'Laika', shortName = 'Laika') {
    super({
      id,
      name,
      shortName,
      subtitle: 'Built-in Cyber-Hound Boss',
      color: '#333742',
      isBoss: true,
    });
    let h = 0;
    for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
    this.staggerSlot = Math.abs(h) % 5;
  }

  private emit(
    ctx: BotContext,
    throttle: number,
    turn: number,
    fire: boolean,
    debug: BotDebugInfo,
    crowdTicks: number
  ): Decision {
    this.prevFireSent = fire;
    // 1v1 and 4-way remain 100% bit-for-bit identical; stagger & batch ONLY in >= 8-tank swarms!
    if (ctx.tanks.length < 8 || fire) {
      return { throttle, turn, fire, debug };
    }
    const ticks = ctx.tick <= 2 ? 2 + this.staggerSlot : crowdTicks;
    if (ticks <= 1) return { throttle, turn, fire: false, debug };
    return {
      segments: [{ ticks, throttle, turn, fire: false }],
      debug,
    };
  }

  onRoundStart(): void {
    this.lastShotTick = -999;
    this.recoilUntilTick = -999;
    this.recoilTurn = 1;
    this.prevFireSent = false;
  }

  private triggerRecoil(ctx: BotContext): void {
    this.lastShotTick = ctx.tick;
    this.recoilUntilTick = ctx.tick + 30; // 0.25s crisp cobra peel-off
    // Peel toward whichever side has more open wall clearance
    const leftDir = { x: Math.cos(ctx.self.angle - 1.2), y: Math.sin(ctx.self.angle - 1.2) };
    const rightDir = { x: Math.cos(ctx.self.angle + 1.2), y: Math.sin(ctx.self.angle + 1.2) };
    const dL = sweepWall(ctx.self, leftDir, 80, TANK_BOUND_RADIUS * 0.6, ctx.map).dist;
    const dR = sweepWall(ctx.self, rightDir, 80, TANK_BOUND_RADIUS * 0.6, ctx.map).dist;
    this.recoilTurn = dL > dR ? -1 : 1;
  }

  decide(ctx: BotContext): Decision {
    const { self, enemies, map } = ctx;
    if (!self.alive) return { throttle: 0, turn: 0, fire: false };
    if (self.chargingWeapon) {
      this.prevFireSent = false;
      return { throttle: 0, turn: 0, fire: false, debug: { mode: `CHARGING_${self.chargingWeapon.toUpperCase()}` } };
    }

    // Episode 6 Frag remote detonation: detonate own live frag when close to an enemy and safe from self
    let wantRemoteFrag = false;
    const ownFrag = ctx.bullets.find(
      (b) => b.kind === 'frag' && b.ownerId === self.id && b.capturedBy === null && b.age >= WEAPONS.frag.manualDetonateMinAge
    );
    if (ownFrag && !this.prevFireSent) {
      const distSelf = distance(ownFrag, self);
      if (distSelf >= 140) {
        for (const e of enemies) {
          if (distance(ownFrag, e) <= 95) {
            wantRemoteFrag = true;
            break;
          }
        }
      }
    }

    // 1) Law 1: Reflex Sidestep against imminent bullets, charging beams & armed mines (ALWAYS active, even during 2s victory grace!)
    const evade = self.divineShieldRemaining > 0.25 ? null : this.findEvadeMove(ctx);
    if (enemies.length === 0) {
      return evade
        ? this.emit(
            ctx,
            evade.throttle,
            evade.turn,
            false,
            { mode: 'VICTORY_DODGE', evadeVector: { from: { x: self.x, y: self.y }, to: evade.escapePoint } },
            2
          )
        : this.emit(ctx, 0, 0, false, { mode: 'VICTORY' }, 4);
    }

    // 2) Law 2: Surgical 0/1/2-bounce (or 6-bounce Laser / piercing Railgun) kill shot solver
    const anyOwnFrag = ctx.bullets.some(
      (b) => b.kind === 'frag' && b.ownerId === self.id && b.capturedBy === null
    );
    const canFire =
      !anyOwnFrag &&
      self.fireCooldown <= 0 &&
      (self.heldWeapon !== null || self.ammo > 0 || ctx.unlimitedAmmo);
    const skipShotInCrowd =
      ctx.tanks.length >= 8 && (!canFire || ctx.tick - this.lastShotTick < 18);
    const shot = skipShotInCrowd ? null : this.findLethalShot(ctx);

    if (evade) {
      const opportunisticFire = Boolean(
        wantRemoteFrag ||
          (canFire &&
            self.heldWeapon !== 'laser' &&
            self.heldWeapon !== 'railgun' &&
            shot &&
            Math.abs(angleDiff(self.angle, shot.angle)) < 0.08 &&
            ctx.tick - this.lastShotTick >= 22)
      );
      if (opportunisticFire && !wantRemoteFrag) this.triggerRecoil(ctx);
      return this.emit(
        ctx,
        evade.throttle,
        evade.turn,
        opportunisticFire,
        {
          mode: 'SIDESTEP',
          evadeVector: { from: { x: self.x, y: self.y }, to: evade.escapePoint },
          aimRays: shot ? [shot.ray] : undefined,
        },
        3
      );
    }

    if (wantRemoteFrag) {
      const stalk = this.stalkMove(ctx);
      return this.emit(ctx, stalk.throttle, stalk.turn, true, { mode: 'FRAG_DETONATE' }, 1);
    }

    // Cobra Recoil-Step: right after firing, peel diagonally off the firing line to dodge return fire!
    if (ctx.tick < this.recoilUntilTick) {
      return this.emit(ctx, -1, this.recoilTurn, false, { mode: 'COBRA_PEEL' }, 4);
    }

    // Drop mine tactically if an enemy is chasing close behind
    if (self.heldWeapon === 'mine' && self.fireCooldown <= 0) {
      const chaser = enemies.find((e) => distance(self, e) < 170);
      if (chaser && ctx.tick - this.lastShotTick > 90) {
        this.lastShotTick = ctx.tick;
        return { throttle: 1, turn: 0, fire: true, debug: { mode: 'MINE_TRAP' } };
      }
    }

    // Snap-turn and execute lethal bank shot when target is in kill window
    if (shot && canFire) {
      const err = angleDiff(self.angle, shot.angle);
      const fireTol = self.heldWeapon === 'laser' || self.heldWeapon === 'railgun' ? 0.045 : 0.075;
      const shouldFire = Math.abs(err) <= fireTol && ctx.tick - this.lastShotTick >= 24;
      if (shouldFire) this.triggerRecoil(ctx);
      const turn = clamp(err * 5.5, -1, 1);
      // Never charge straight into an opponent's muzzle while lining up a corridor shot!
      const throttle = shot.bounces === 0 && shot.dist < 220 ? -0.35 : 0;
      return this.emit(
        ctx,
        throttle,
        turn,
        shouldFire,
        {
          mode:
            self.heldWeapon === 'railgun'
              ? 'SNIPE_RAILGUN'
              : shot.bounces === 0
              ? 'SNIPE_DIRECT'
              : `SNIPE_BANK_${shot.bounces}`,
          aimRays: [shot.ray],
          targetPoint: shot.targetPoint,
        },
        3
      );
    }

    // 3) Law 3: Corner-cutting BFS stalk toward nearest enemy (or nearby high-value pickup)
    const stalk = this.stalkMove(ctx);
    const debug: BotDebugInfo = {
      mode: stalk.mode,
      pathPoints: stalk.pathPoints,
      targetPoint: stalk.waypoint,
    };

    // Launch homing missile immediately when facing down an open corridor
    const fireHoming =
      self.heldWeapon === 'homing' &&
      canFire &&
      !sweepWall(self, { x: Math.cos(self.angle), y: Math.sin(self.angle) }, 56, 4, map).hit;
    if (fireHoming) this.lastShotTick = ctx.tick;

    return this.emit(ctx, stalk.throttle, stalk.turn, fireHoming, debug, 5);
  }

  /** Law 1: Predict incoming bouncing shells & armed mines; sidestep into cleanest open space. */
  private findEvadeMove(
    ctx: BotContext
  ): { throttle: number; turn: number; escapePoint: Point } | null {
    const { self, bullets, mines, chargingBeams, map } = ctx;
    const dangerR = TANK_BOUND_RADIUS + 8;
    let worstUrgency = 0;
    let threatNx = 0;
    let threatNy = 0;

    // Episode 6: Dodge locked Laser & Railgun charging warning beams immediately!
    for (const cb of chargingBeams) {
      if (cb.ownerId === self.id && cb.kind === 'railgun') continue;
      const hitR = dangerR + cb.radius + 6;
      for (let i = 0; i < cb.points.length - 1; i++) {
        if (cb.ownerId === self.id && i === 0) continue;
        const p0 = cb.points[i];
        const p1 = cb.points[i + 1];
        const cp = closestPointOnSegment(self.x, self.y, p0.x, p0.y, p1.x, p1.y);
        if (cp.distSq < hitR * hitR) {
          const urgency = 12.0 / Math.max(0.08, cb.remaining);
          if (urgency > worstUrgency) {
            worstUrgency = urgency;
            const rx = self.x - cp.x;
            const ry = self.y - cp.y;
            const rl = Math.hypot(rx, ry);
            if (rl > 1) {
              threatNx = rx / rl;
              threatNy = ry / rl;
            } else {
              const sdx = p1.x - p0.x;
              const sdy = p1.y - p0.y;
              const sl = Math.max(1, Math.hypot(sdx, sdy));
              threatNx = -sdy / sl;
              threatNy = sdx / sl;
            }
          }
          break;
        }
      }
    }

    const activeTraces: Array<{ b: (typeof bullets)[number]; trace: ReturnType<typeof traceBounces> }> = [];
    for (const b of bullets) {
      if (b.capturedBy === self.id) continue;
      if (b.ownerId === self.id && b.age < CONTEST_PROFILE.selfHitGrace + 0.06) continue;
      if (self.magnetRemaining > 0.35 && distance(self, b) <= WEAPONS.magnet.radius + 10) continue;
      const lookDist = Math.min(b.speed * 0.92, b.speed * b.remaining);
      if (distance(self, b) > lookDist + dangerR + 24) continue;

      const trace = traceBounces({ x: b.x, y: b.y }, b.angle, 2, lookDist, b.radius, map);
      activeTraces.push({ b, trace });
      let traveled = 0;
      for (const seg of trace.segments) {
        const cp = closestPointOnSegment(self.x, self.y, seg.from.x, seg.from.y, seg.to.x, seg.to.y);
        const hitR = dangerR + b.radius;
        if (cp.distSq < hitR * hitR) {
          const hitDist = traveled + distance(seg.from, cp);
          const ttc = Math.max(0.05, hitDist / b.speed);
          const urgency = (1 / ttc) * (1.2 - Math.sqrt(cp.distSq) / hitR);
          if (urgency > worstUrgency) {
            worstUrgency = urgency;
            // Perpendicular escape direction away from the bullet segment
            const rx = self.x - cp.x;
            const ry = self.y - cp.y;
            const rl = Math.hypot(rx, ry);
            if (rl > 1) {
              threatNx = rx / rl;
              threatNy = ry / rl;
            } else {
              threatNx = -seg.dir.y;
              threatNy = seg.dir.x;
            }
          }
          break;
        }
        traveled += seg.dist;
      }
    }

    // Armed mine proximity reflex
    for (const m of mines) {
      if (!m.armed && m.armRemaining > 0.25) continue;
      const d = distance(self, m);
      if (d < m.blastRadius + 16) {
        const urgency = 4.0 / Math.max(0.15, d / 40);
        if (urgency > worstUrgency) {
          worstUrgency = urgency;
          threatNx = (self.x - m.x) / Math.max(1, d);
          threatNy = (self.y - m.y) / Math.max(1, d);
        }
      }
    }

    if (worstUrgency <= 0) return null;

    // Test 6 crisp evade primitives with 3-step curved arc integration (total 0.45s)
    const candidates = [
      { throttle: 1, turn: 1 },
      { throttle: 1, turn: -1 },
      { throttle: -1, turn: 1 },
      { throttle: -1, turn: -1 },
      { throttle: 1, turn: 0 },
      { throttle: -1, turn: 0 },
    ];

    let bestScore = -Infinity;
    let best = { throttle: -1, turn: 1, escapePoint: { x: self.x, y: self.y } };

    for (const c of candidates) {
      let px = self.x;
      let py = self.y;
      let ang = self.angle;
      let minClearance = Infinity;
      let wallPenalty = 0;

      const stepDt = 0.15;
      for (let s = 1; s <= 3; s++) {
        ang = wrapAngle(ang + c.turn * CONTEST_PROFILE.turn * stepDt);
        const spd = c.throttle > 0 ? CONTEST_PROFILE.speed : CONTEST_PROFILE.reverseSpeed;
        const resolved = tankWallContact(
          { x: px + Math.cos(ang) * c.throttle * spd * stepDt, y: py + Math.sin(ang) * c.throttle * spd * stepDt, angle: ang },
          map
        );
        px = resolved.x;
        py = resolved.y;
        if (resolved.hit) wallPenalty += 6;

        for (const { b, trace } of activeTraces) {
          for (const seg of trace.segments) {
            const cp = closestPointOnSegment(px, py, seg.from.x, seg.from.y, seg.to.x, seg.to.y);
            const clear = Math.sqrt(cp.distSq) - (TANK_BOUND_RADIUS + b.radius);
            if (clear < minClearance) minClearance = clear;
          }
        }
        for (const m of mines) {
          const clear = Math.hypot(px - m.x, py - m.y) - (m.blastRadius + 6);
          if (clear < minClearance) minClearance = clear;
        }
        for (const cb of chargingBeams) {
          if (cb.ownerId === self.id && cb.kind === 'railgun') continue;
          for (let i = 0; i < cb.points.length - 1; i++) {
            if (cb.ownerId === self.id && i === 0) continue;
            const cp = closestPointOnSegment(
              px,
              py,
              cb.points[i].x,
              cb.points[i].y,
              cb.points[i + 1].x,
              cb.points[i + 1].y
            );
            const clear = Math.sqrt(cp.distSq) - (TANK_BOUND_RADIUS + cb.radius + 4);
            if (clear < minClearance) minClearance = clear;
          }
        }
      }

      const escapeAlign = (px - self.x) * threatNx + (py - self.y) * threatNy;
      const score = minClearance * 6.0 + escapeAlign * 1.4 - wallPenalty;

      if (score > bestScore) {
        bestScore = score;
        best = { throttle: c.throttle, turn: c.turn, escapePoint: { x: px, y: py } };
      }
    }

    return best;
  }

  /** Law 2: Exact 0/1/2-bounce (or 6-bounce Laser) bank-shot & lead solver with self-hit guard. */
  private findLethalShot(
    ctx: BotContext
  ): { angle: number; bounces: number; dist: number; ray: readonly Point[]; targetPoint: Point } | null {
    const { self, enemies, map } = ctx;
    const isRailgun = self.heldWeapon === 'railgun';
    const isLaser = self.heldWeapon === 'laser';
    const isFrag = self.heldWeapon === 'frag';

    // Episode 6 Railgun: straight wall-piercing shot with 0.45s charge lead
    if (isRailgun) {
      let bestRail:
        | { angle: number; bounces: number; dist: number; score: number; ray: readonly Point[]; targetPoint: Point }
        | null = null;
      for (const e of enemies) {
        const predPt = {
          x: clamp(e.x + e.vx * WEAPONS.railgun.chargeTime * 0.6, 16, map.width - 16),
          y: clamp(e.y + e.vy * WEAPONS.railgun.chargeTime * 0.6, 16, map.height - 16),
        };
        const ang = bearing(self, predPt);
        const d = distance(self, predPt);
        const turnCost = Math.abs(angleDiff(self.angle, ang));
        const score = 1500 - d * 0.25 - turnCost * 180;
        if (!bestRail || score > bestRail.score) {
          bestRail = {
            angle: ang,
            bounces: 0,
            dist: d,
            score,
            ray: [{ x: self.x, y: self.y }, predPt],
            targetPoint: predPt,
          };
        }
      }
      return bestRail;
    }

    const maxBounces = isLaser ? WEAPONS.laser.maxBounces : 2;
    const maxRange = isLaser ? 1400 : isFrag ? Math.min(540, WEAPONS.frag.speed * WEAPONS.frag.fuse) : 520;
    const projRadius = isLaser ? WEAPONS.laser.radius : SHELL_RADIUS;
    const projSpeed = isLaser ? 99999 : isFrag ? WEAPONS.frag.speed : CONTEST_PROFILE.shellSpeed;

    // Prune enemies geometrically unreachable within maxRange (100% lossless!)
    const isCrowd = ctx.tanks.length >= 8;
    let inRangeEnemies = isLaser
      ? enemies
      : enemies.filter((e) => distance(self, e) <= maxRange + 45);
    if (inRangeEnemies.length === 0) return null;
    if (isCrowd && inRangeEnemies.length > 4) {
      inRangeEnemies = inRangeEnemies
        .slice()
        .sort((a, b) => distance(self, a) - distance(self, b))
        .slice(0, 4);
    }

    // Candidate angles: direct lead angles to reachable enemies + uniform bank-shot rays
    const angles: number[] = [];
    for (const e of inRangeEnemies) {
      const d = distance(self, e);
      const leadT = isLaser ? 0 : Math.min(0.65, d / projSpeed);
      const leadPt = { x: e.x + e.vx * leadT, y: e.y + e.vy * leadT };
      angles.push(bearing(self, e));
      angles.push(bearing(self, leadPt));
    }
    const RAY_COUNT =
      isCrowd ? (isLaser ? 36 : 16) : isLaser ? 64 : 44;
    for (let i = 0; i < RAY_COUNT; i++) {
      angles.push(wrapAngle(self.angle + (i / RAY_COUNT) * Math.PI * 2));
    }

    let best:
      | { angle: number; bounces: number; dist: number; score: number; ray: readonly Point[]; targetPoint: Point }
      | null = null;

    for (const ang of angles) {
      const dir = { x: Math.cos(ang), y: Math.sin(ang) };
      // Reject shots whose muzzle is jammed into a wall (prevents instant backfire suicide)
      const muzzleCheck = sweepWall(self, dir, MUZZLE_OFFSET + 4, projRadius, map);
      if (muzzleCheck.hit) continue;

      const origin = isLaser ? { x: self.x, y: self.y } : muzzlePosition({ x: self.x, y: self.y, angle: ang });
      const trace = traceBounces(origin, ang, maxBounces, maxRange, projRadius, map);

      // Evaluate segments for first hit (rejecting any shot that hits self before enemy!)
      let traveled = 0;
      let hitEnemy: Tank | null = null;
      let hitDist = 0;
      let hitBounces = 0;
      let hitPt: Point | null = null;
      let selfHazard = false;

      for (const seg of trace.segments) {
        // Check self-hit on bounced segments
        if (seg.bounceIndex >= 1) {
          const selfHit = sweepTank(seg.from, seg.dir, seg.dist, projRadius + 4, self);
          if (selfHit.hit) {
            selfHazard = true;
            break;
          }
        }

        // Check enemy hit with mild velocity lead for non-laser shells
        let closestSegDist = seg.dist;
        for (const e of inRangeEnemies) {
          const eta = isLaser ? 0 : Math.min(0.55, (traveled + seg.dist * 0.5) / projSpeed);
          const predPose = {
            x: e.x + e.vx * eta * 0.65,
            y: e.y + e.vy * eta * 0.65,
            angle: e.angle,
          };
          const h = sweepTank(seg.from, seg.dir, closestSegDist, projRadius, predPose);
          if (h.hit && h.dist < closestSegDist) {
            closestSegDist = h.dist;
            hitEnemy = e;
            hitDist = traveled + h.dist;
            hitBounces = seg.bounceIndex;
            hitPt = h.point;
          }
        }

        if (hitEnemy) break;
        traveled += seg.dist;
      }

      if (selfHazard || !hitEnemy || !hitPt) continue;
      // Don't waste frag grenade right in our own face!
      if (isFrag && hitDist < 90) continue;

      const turnCost = Math.abs(angleDiff(self.angle, ang));
      const score = 1000 - hitBounces * 160 - hitDist * 0.65 - turnCost * 140;
      if (!best || score > best.score) {
        best = { angle: ang, bounces: hitBounces, dist: hitDist, score, ray: trace.points, targetPoint: hitPt };
      }
    }

    return best;
  }

  /** Law 3: Relentless BFS pursuit with line-of-sight corner cutting & opportunistic pickup grab. */
  private stalkMove(ctx: BotContext): {
    throttle: number;
    turn: number;
    waypoint: Point;
    pathPoints: Point[];
    mode: string;
  } {
    const { self, enemies, pickups, map } = ctx;
    const myCell = cellAt(self, map);

    // Find closest enemy by real BFS corridor steps (ONE BFS from myCell gives exact distance to ALL enemies & pickups!)
    const myField = bfsDistanceField(myCell, map);
    let targetCell = cellAt(enemies[0], map);
    let bestEnemySteps = Infinity;
    for (const e of enemies) {
      const ec = cellAt(e, map);
      const steps = myField[ec.row * map.cols + ec.col];
      if (steps >= 0 && steps < bestEnemySteps) {
        bestEnemySteps = steps;
        targetCell = ec;
      }
    }

    // Detour for nearby high-value powerup
    let mode = 'STALK';
    let bestPickupScore = -Infinity;
    for (const p of pickups) {
      const pc = cellAt(p, map);
      const steps = myField[pc.row * map.cols + pc.col];
      const maxSteps =
        p.type === 'railgun' || p.type === 'divineShield'
          ? 6
          : p.type === 'laser' || p.type === 'shield' || p.type === 'homing' || p.type === 'magnet' || p.type === 'camouflage'
          ? 5
          : 3;
      if (steps >= 0 && steps <= maxSteps && steps <= bestEnemySteps + 1) {
        const val = maxSteps * 10 - steps * 3;
        if (val > bestPickupScore) {
          bestPickupScore = val;
          targetCell = pc;
          mode = `GRAB_${p.type.toUpperCase()}`;
        }
      }
    }

    const cells = bfsPath(myCell, targetCell, map);
    const pathPoints = cells.map((c) => cellCenter(c.col, c.row, map));

    // Line-of-sight string-pulling: aim at the furthest directly clear node along the path
    let waypoint = pathPoints[Math.min(1, pathPoints.length - 1)] ?? { x: self.x, y: self.y };
    for (let i = Math.min(pathPoints.length - 1, 5); i >= 1; i--) {
      const pt = pathPoints[i];
      const d = distance(self, pt);
      if (d < 1) continue;
      const dir = { x: (pt.x - self.x) / d, y: (pt.y - self.y) / d };
      if (!sweepWall(self, dir, d, TANK_BOUND_RADIUS * 0.72, map).hit) {
        waypoint = pt;
        break;
      }
    }

    const desired = bearing(self, waypoint);
    const diff = angleDiff(self.angle, desired);
    const turn = clamp(diff * 3.4, -1, 1);

    // Corner-cutting throttle: full speed when roughly aligned, reverse-pivot if facing opposite
    let throttle = 1;
    if (Math.abs(diff) > 2.25) {
      // Check if reversing smoothly toward waypoint is wall-free
      const revX = self.x - Math.cos(self.angle) * 20;
      const revY = self.y - Math.sin(self.angle) * 20;
      throttle = !tankWall({ x: revX, y: revY, angle: self.angle }, map) ? -0.85 : 0.15;
    } else if (Math.abs(diff) > 1.05) {
      throttle = 0.25;
    }

    return { throttle, turn, waypoint, pathPoints, mode };
  }
}
