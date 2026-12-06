import { AbstractPlayer } from '../../sdk/abstract-player.ts';
import { sweepTank, sweepWall, tankWallContact, traceBounces } from '../../engine/geometry.ts';
import { angleDiff, bearing, clamp, distance, distSq, TAU } from '../../engine/math.ts';
import { bfsDistanceField, cellAt, cellCenter, neighbors } from '../../engine/queries.ts';
import { CONTEST_PROFILE as RULE, MUZZLE_OFFSET, TANK_BOUND_RADIUS, WEAPONS } from '../../engine/rules.ts';
import type { BotContext as EngineContext, ContestantMetadata, Decision, Point, ReadonlyGameMap, Tank as EngineTank, TankPose } from '../../engine/types.ts';

type BeamKind = 'laser' | 'railgun';
type Tank = Omit<EngineTank, 'heldWeapon'> & {
  readonly heldWeapon: EngineTank['heldWeapon'] | 'railgun';
  readonly divineShieldRemaining?: number; readonly camoRemaining?: number; readonly magnetRemaining?: number;
  readonly chargingWeapon?: BeamKind | null; readonly chargingRemaining?: number;
};
type WarningBeam = Point & { readonly points: readonly Point[]; readonly ownerId: string; readonly radius: number; readonly remaining: number };
type Bullet = EngineContext['bullets'][number] & { readonly capturedBy?: string | null };
type Pickup = Omit<EngineContext['pickups'][number], 'type'> & {
  readonly type: EngineContext['pickups'][number]['type'] | 'railgun' | 'camouflage' | 'divineShield' | 'magnet';
};
type BotContext = Omit<EngineContext, 'self' | 'enemies' | 'tanks' | 'chargingBeams' | 'pickups' | 'bullets'> & {
  readonly self: Tank; readonly tanks: readonly Tank[]; readonly enemies: readonly Tank[];
  readonly chargingBeams?: readonly WarningBeam[]; readonly pickups: readonly Pickup[]; readonly bullets: readonly Bullet[];
};
const gear = WEAPONS as typeof WEAPONS & {
  laser: {chargeTime?: number}; railgun?: {chargeTime: number; radius: number};
  frag: {manualDetonateMinAge?: number}; magnet?: {radius: number; orbitRadius: number; orbitAngularSpeed: number; releaseImmunity: number};
  camouflage?: {duration: number};
};
const protection = (tank: Tank) => Math.max(tank.divineShieldRemaining ?? 0, tank.shieldInvuln);
const roundLimit = (RULE as typeof RULE & {maxRoundDuration?: number}).maxRoundDuration ?? Infinity;
const chargeTime = (weapon: BeamKind) => weapon === 'railgun' ? (gear.railgun?.chargeTime ?? 0) : (gear.laser.chargeTime ?? 0);

export const GPT62ASTRA_META: ContestantMetadata = {
  id: 'gpt6.2astra', name: 'gpt6.2astra', shortName: 'gpt6.2astra', subtitle: 'GPT-6.2-Astra', color: '#10a37f',
};

type Drive = { heading: number; throttle: number };
type Rollout = {pos: Point; angle: number; peak: number; sum: number; first: Drive; score: number};
type Track = { tank: Tank; vx: number; vy: number; horizon: number; range: number };
type Hazard = { x: number; y: number; pad: number; weight: number; triggerPad?: number };
type Aim = { heading: number; value: number };
type BeamTarget = { tank: Tank; pose: TankPose; value: number };
type BeamLane = { origin: Point; dir: Point; length: number; radius: number };
const STEP = 1 / 15, DEPTH = 22;
const unit = (angle: number): Point => ({ x: Math.cos(angle), y: Math.sin(angle) });
const turnTo = (from: number, to: number, duration: number) => clamp(angleDiff(from, to), -RULE.turn * duration, RULE.turn * duration);

function clear(from: Point, to: Point, radius: number, map: ReadonlyGameMap): boolean {
  const span = distance(from, to);
  return span < 0.001 || !sweepWall(from, { x: (to.x-from.x)/span, y: (to.y-from.y)/span }, span, radius, map).hit;
}

export class Gpt62AstraContestant extends AbstractPlayer {
  private local: ReadonlyGameMap[] = [];
  private rayTiles: ReadonlyGameMap[] = [];
  private tracks: Track[] = [];
  private waypoint: Point = { x: 0, y: 0 };
  private collecting = false;
  private format: 'duel' | 'skirmish' | 'crowd' | 'siege' = 'duel';
  private outnumbered = false;
  private aim: Aim | null = null;
  private motion: Drive = { heading: 0, throttle: 0 };
  private lastWeapon: Tank['heldWeapon'] = null;
  private lastCount = -1;
  private evading = false;
  private samples: Hazard[][] = Array.from({ length: DEPTH + 1 }, () => []);
  private lanes: BeamLane[][] = Array.from({length:DEPTH+1}, () => []);
  private lastCamo: readonly Pickup[] = [];
  private ghosts = new Map<string, { pose: TankPose; until: number }>();
  private immuneUntil = new Map<number, number>();
  private lastFire = false;
  private lastWarnings = 0;
  constructor() { super(GPT62ASTRA_META); }
  onRoundStart(): void {
    this.rayTiles=[]; this.local = []; this.aim = null; this.lastCount = -1; this.lastWeapon = null; this.evading = false;
    this.tracks = []; this.motion = { heading: 0, throttle: 0 }; this.collecting = false;
    this.lastCamo=[]; this.ghosts.clear(); this.immuneUntil.clear(); this.lastFire=false; this.lastWarnings=0;
  }
  private cell(point: Point, map: ReadonlyGameMap): number {
    return clamp(Math.floor(point.x / map.cell), 0, map.cols-1) + map.cols * clamp(Math.floor(point.y / map.cell), 0, map.rows-1);
  }
  private region(point: Point, map: ReadonlyGameMap): ReadonlyGameMap {
    const index = this.cell(point, map);
    if (!this.local[index]) {
      const left = index % map.cols * map.cell, top = Math.floor(index / map.cols) * map.cell;
      const pad = 32;
      this.local[index] = { ...map, walls: map.walls.filter(wall => wall.x2 >= left-pad && wall.x1 <= left+map.cell+pad && wall.y2 >= top-pad && wall.y1 <= top+map.cell+pad) };
    }
    return this.local[index];
  }
  private rayTile(point: Point, map: ReadonlyGameMap): ReadonlyGameMap {
    const index=this.cell(point,map);
    if (!this.rayTiles[index]) {
      const left=(index%map.cols)*map.cell, top=Math.floor(index/map.cols)*map.cell;
      const padding=108+map.wallRadius+WEAPONS.frag.radius+1;
      const walls=map.walls.filter(wall=>wall.x2>=left-padding && wall.x1<=left+map.cell+padding && wall.y2>=top-padding && wall.y1<=top+map.cell+padding);
      this.rayTiles[index]={...map,walls};
    }
    return this.rayTiles[index];
  }
  private trace(origin: Point, angle: number, maxBounces: number, maxRange: number, radius: number, map: ReadonlyGameMap): ReturnType<typeof traceBounces> {
    let from=origin, dir=unit(angle), remaining=maxRange, bounces=0;
    const points: Point[]=[origin];
    const segments: {from: Point;to: Point;dir: Point;dist: number;bounceIndex: number}[]=[];
    while (bounces<=maxBounces && remaining>0.05) {
      const near=Math.min(108,remaining);
      let hit=sweepWall(from,dir,near,radius,this.rayTile(from,map));
      if (!hit.hit && near<remaining) hit=sweepWall(from,dir,remaining,radius,map);
      points.push(hit.point);
      segments.push({from,to:hit.point,dir,dist:hit.dist,bounceIndex:bounces});
      remaining-=hit.dist;
      if (!hit.hit || bounces===maxBounces) break;
      const normal=hit.normal, dot=dir.x*normal.x+dir.y*normal.y;
      let reflectedX=dir.x-2*dot*normal.x, reflectedY=dir.y-2*dot*normal.y;
      const length=Math.hypot(reflectedX,reflectedY);
      if (length>1e-6) {reflectedX/=length; reflectedY/=length;}
      from={x:hit.point.x+0.08*normal.x,y:hit.point.y+0.08*normal.y};
      dir={x:reflectedX,y:reflectedY}; bounces++;
    }
    return {points,segments,totalDist:maxRange-Math.max(0,remaining),bounces};
  }
  private navigate(ctx: BotContext): void {
    const { self, map } = ctx;
    for (const pickup of this.lastCamo) {
      if (pickup.remaining<0.12 || ctx.pickups.some(other=>other.id===pickup.id)) continue;
      for (const tank of ctx.enemies) if (!tank.vx && !tank.vy && !tank.omega && distSq(tank,pickup)<29**2) {
        this.ghosts.set(tank.id,{pose:tank,until:ctx.time+(gear.camouflage?.duration ?? 0)});
      }
    }
    this.lastCamo=ctx.pickups.filter(pickup=>pickup.type==='camouflage');
    for (const [id,ghost] of this.ghosts) {
      const observed=ctx.enemies.find(enemy=>enemy.id===id);
      if (!observed || ctx.time>=ghost.until || observed.vx || observed.vy || observed.omega || observed.chargingWeapon ||
        observed.angle!==ghost.pose.angle || distSq(observed,ghost.pose)>0.01 || ctx.bullets.some(bullet=>bullet.ownerId===id && bullet.age<0.11)) this.ghosts.delete(id);
    }
    const field = bfsDistanceField(cellAt(self, map), map);
    const metric = (point: Point) => field[this.cell(point, map)] * map.cell * 0.70 + distance(self, point)*0.30;
    const targetCost = (enemy: Tank) => metric(enemy) + (this.ghosts.has(enemy.id)?270:0) + Math.min(120,protection(enemy)*65) - (enemy.chargingWeapon?45:0);
    const enemies = ctx.enemies.slice().sort((first, second) => targetCost(first) - targetCost(second));
    this.tracks = enemies.slice(0, 3).map(tank => {
      const speed = Math.hypot(tank.vx, tank.vy), range = distance(self, tank);
      let horizon = Math.abs(tank.omega) > 2 ? 0.65 : 1.65;
      if (speed > 1) horizon = Math.min(horizon, sweepWall(tank, {x:tank.vx/speed, y:tank.vy/speed}, horizon*speed, 14, map).dist/speed);
      return {tank, vx:tank.vx, vy:tank.vy, horizon, range};
    });
    const foe = this.tracks[0];
    let goal: Point = foe?.tank ?? self;
    let best = foe ? metric(goal) : Infinity;
    this.collecting = false;
    for (const pickup of ctx.pickups) {
      const eta = Math.max(distance(self,pickup)/RULE.speed,field[this.cell(pickup,map)]*0.65);
      if (!foe || eta > Math.min(pickup.remaining,roundLimit-ctx.time)) continue;
      const heldValue = self.heldWeapon && self.heldCharges ? (self.heldWeapon==='railgun' ? 215 : self.heldWeapon==='laser' ? 155 : 45) : 0;
      const buffCost = self.buffRemaining>eta+2 ? 80 : 0;
      const premium = {shield:self.hasShield?-160:290, laser:235-heldValue, railgun:330-heldValue,
        homing:215-heldValue, rapid:110-buffCost, triple:135-buffCost, frag:145-heldValue, mine:65-heldValue,
        divineShield:255+Math.max(0,120-foe.range/2)-50*(self.divineShieldRemaining??0),
        camouflage:175-25*(self.camoRemaining??0), magnet:245+Math.min(65,ctx.bullets.length*4)-35*(self.magnetRemaining??0)}[pickup.type];
      const cost = metric(pickup) * 1.13 - premium + (foe.range < 160 ? 155 : 0);
      if (cost < best) { best = cost; goal = pickup; this.collecting = true; }
    }
    const dest = cellAt(goal, map), costs = bfsDistanceField(dest, map);
    let current = cellAt(self, map), waypoint: Point = self;
    for (let hop = 0; hop < 5; hop++) {
      const steps = costs[current.col + current.row * map.cols];
      if (!steps) { if (clear(self, goal, 17, map)) waypoint = goal; break; }
      let choice: typeof current | undefined, choiceCost = Infinity;
      for (const next of neighbors(current.col, current.row, map)) {
        if (costs[next.col + next.row*map.cols] !== steps-1) continue;
        const middle = cellCenter(next.col, next.row, map);
        let price = distance(self, middle) + 0.14*distance(goal,middle);
        for (const mine of ctx.mines) if (distSq(mine,middle)<(mine.blastRadius+18)**2 && mine.life-mine.age>hop*0.6 && protection(self)<(hop+1)*0.65) price+=240;
        if (ctx.enemies.length > 1) for (const enemy of enemies.slice(0,5)) {
          if (enemy !== goal && distSq(enemy,middle)<150*150) price += 85;
        }
        if (price < choiceCost) { choiceCost = price; choice = next; }
      }
      if (!choice) break;
      const middle = cellCenter(choice.col, choice.row, map);
      if (!clear(self, middle, 17.5, map)) {
        if (hop === 0) waypoint = cellCenter(current.col,current.row,map);
        break;
      }
      waypoint = middle; current = choice;
    }
    this.waypoint = waypoint;
  }
  private predict(tank: Tank, delay: number, map: ReadonlyGameMap): TankPose {
    const speed=Math.hypot(tank.vx,tank.vy);
    if (speed<1 || tank.chargingWeapon) return tank;
    const travel=sweepWall(tank,{x:tank.vx/speed,y:tank.vy/speed},speed*delay,14,speed*delay+14<=108 ? this.rayTile(tank,map) : map).dist/speed;
    return {x:tank.x+tank.vx*travel,y:tank.y+tank.vy*travel,angle:tank.angle+tank.omega*travel};
  }
  private beamTargets(ctx: BotContext, kind: BeamKind): BeamTarget[] {
    const delay=chargeTime(kind);
    return ctx.tanks.filter(tank=>tank.alive && tank.id!==ctx.self.id).map(tank=>({tank,pose:this.predict(tank,delay,ctx.map),
      value: !ctx.enemies.some(enemy=>enemy.id===tank.id) ? -1000 : protection(tank)>delay || this.ghosts.has(tank.id) ? 0 :
        185+(tank.chargingRemaining && tank.chargingRemaining>=delay ? 30 : 0)-(tank.hasShield?60:0)}));
  }
  private beam(ctx: BotContext, pose: TankPose, angle: number, targets: BeamTarget[]): number {
    if (ctx.self.heldWeapon==='railgun') {
      const dir=unit(angle), range=Math.hypot(ctx.map.width,ctx.map.height), radius=gear.railgun!.radius;
      let total=0;
      for (const target of targets) if (sweepTank(pose,dir,range,radius,target.pose).hit) {
        const lateral=Math.abs((target.pose.x-pose.x)*dir.y-(target.pose.y-pose.y)*dir.x);
        total+=target.value>0 ? target.value-1.6*lateral : target.value;
      }
      return total;
    }
    const weapon = WEAPONS.laser;
    const trace = this.trace(pose, angle, weapon.maxBounces, weapon.maxRange, weapon.radius, ctx.map);
    let traveled = 0, reward=0;
    for (const seg of trace.segments) {
      const selfHit=seg.bounceIndex>0 && sweepTank(seg.from,seg.dir,seg.dist,weapon.radius,pose);
      let nearest=selfHit && selfHit.hit ? selfHit.dist : seg.dist, victim: BeamTarget | undefined;
      if (!reward) for (const target of targets) {
        const hit=sweepTank(seg.from,seg.dir,nearest,weapon.radius,target.pose);
        if (hit.hit && hit.dist<nearest) {nearest=hit.dist; victim=target;}
      }
      if (victim) {
        if (victim.value<=0) return victim.value;
        const lateral=Math.abs((victim.pose.x-seg.from.x)*seg.dir.y-(victim.pose.y-seg.from.y)*seg.dir.x);
        reward=victim.value-Math.min(37,(traveled+nearest)*0.025)-lateral;
        if ((victim.tank.chargingRemaining??0)>chargeTime('laser') || protection(ctx.self)>chargeTime('laser')) return reward;
      }
      if (selfHit && selfHit.hit) return -1000;
      traveled += seg.dist;
    }
    return reward;
  }
  private shell(ctx: BotContext, pose: TankPose, angle: number): number {
    const frag = ctx.self.heldWeapon === 'frag';
    const radius = frag ? WEAPONS.frag.radius : RULE.shellRadius, speed = frag ? WEAPONS.frag.speed : RULE.shellSpeed;
    const length = MUZZLE_OFFSET + (frag ? speed*WEAPONS.frag.fuse : 550);
    const trace = this.trace(pose, angle, 6, length, radius, ctx.map);
    if (trace.segments[0].dist < MUZZLE_OFFSET + 5) return -1000;
    let traveled = 0, best = 0, firstLikelyHit = Infinity;
    for (const seg of trace.segments) {
      const {from,dir} = seg;
      if (seg.bounceIndex > 0) {
        const along = clamp((pose.x-from.x)*dir.x+(pose.y-from.y)*dir.y,0,seg.dist);
        const near = (pose.x-from.x-dir.x*along)**2+(pose.y-from.y-dir.y*along)**2;
        if (near < 24*24 && traveled+along < MUZZLE_OFFSET+speed*1.35 && firstLikelyHit+30 > traveled+along) return -1000;
      }
      for (const track of this.tracks) {
        for (const lead of [1, 0]) {
          let deltaX = track.tank.x-from.x, deltaY = track.tank.y-from.y;
          let along = clamp(deltaX*dir.x+deltaY*dir.y,0,seg.dist);
          const time = Math.max(0,(traveled+along-MUZZLE_OFFSET)/speed);
          if (protection(track.tank)>time || (track.tank.magnetRemaining??0)>time || this.ghosts.has(track.tank.id) || time>roundLimit-ctx.time) continue;
          const motionTime = Math.min(time,track.horizon)*lead;
          deltaX += track.vx*motionTime; deltaY += track.vy*motionTime;
          along = clamp(deltaX*dir.x+deltaY*dir.y,seg.bounceIndex===0 ? MUZZLE_OFFSET : 0,seg.dist);
          const miss = Math.hypot(deltaX-dir.x*along,deltaY-dir.y*along);
          if (miss > 30) {
            if (frag && gear.frag.manualDetonateMinAge && miss<83 && time>=0.48 && time<WEAPONS.frag.fuse) {
              const burst={x:from.x+dir.x*along,y:from.y+dir.y*along};
              if (distSq(pose,burst)>96**2 && clear(burst,track.tank,WEAPONS.frag.shardRadius,ctx.map)) best=Math.max(best,107-miss*0.47-time*9);
            }
            continue;
          }
          const at = traveled+along;
          const value = 138 - at*0.125 - seg.bounceIndex*7 - miss*1.7 - (lead===0 ? Math.min(24,Math.hypot(track.vx,track.vy)*time*0.55) : 0);
          best = Math.max(best, value - (track.tank.hasShield ? 7 : 0));
          if (miss < 13 && time < 0.55) firstLikelyHit = Math.min(firstLikelyHit,at);
        }
      }
      traveled += seg.dist;
    }
    if (frag) {
      const end = trace.points[trace.points.length-1];
      if (distance(pose,end)<92 || traveled < length-1) return gear.frag.manualDetonateMinAge && best>75 ? best-15 : -1000;
      for (const track of this.tracks) {
        if (this.ghosts.has(track.tank.id) || protection(track.tank)>WEAPONS.frag.fuse || (track.tank.magnetRemaining??0)>WEAPONS.frag.fuse) continue;
        const lead = Math.min(track.horizon,WEAPONS.frag.fuse);
        const future = {x:track.tank.x+track.vx*lead,y:track.tank.y+track.vy*lead};
        if (distance(future,end)<115 && clear(end,future,2.2,ctx.map)) best = Math.max(best,110-distance(future,end)*0.48);
      }
    }
    return best;
  }
  private selectAim(ctx: BotContext): Aim | null {
    const {self,map} = ctx, focus = this.tracks[0];
    if (!focus || self.heldWeapon === 'mine' || self.heldWeapon === 'homing') return null;
    const laser = self.heldWeapon === 'laser', rail=self.heldWeapon==='railgun';
    const targets=laser||rail ? this.beamTargets(ctx,rail?'railgun':'laser') : null;
    if (!targets && focus.range>575) return null;
    const headings = [self.angle];
    if (this.aim) headings.push(this.aim.heading);
    if (targets) for (const target of targets) if (target.value>0) headings.push(bearing(self,target.pose));
    for (const track of this.tracks) {
      if (rail) break;
      const target = track.tank, predicted = Math.min(track.horizon,Math.max(0,track.range-MUZZLE_OFFSET)/RULE.shellSpeed);
      headings.push(bearing(self,target),bearing(self,{x:target.x+track.vx*predicted,y:target.y+track.vy*predicted}));
      if (!laser) headings.push(bearing(self,{x:target.x+track.vx*predicted*0.55,y:target.y+track.vy*predicted*0.55}));
      for (const wall of map.walls) {
        const flat = wall.horizontal, axis = flat ? self.y : self.x, other = flat ? target.y : target.x;
        const face = (flat ? wall.y1 : wall.x1) + Math.sign(axis-(flat ? wall.y1 : wall.x1))*(map.wallRadius+(laser ? WEAPONS.laser.radius : RULE.shellRadius));
        if ((axis-face)*(other-face)<=0 || Math.abs(axis-face)>225) continue;
        const fraction = (axis-face)/(axis+other-2*face);
        const tangent = flat ? self.x + (target.x-self.x)*fraction : self.y + (target.y-self.y)*fraction;
        if (tangent < (flat ? wall.x1 : wall.y1) || tangent > (flat ? wall.x2 : wall.y2)) continue;
        headings.push(Math.atan2((flat ? 2*face-target.y : target.y)-self.y,(flat ? target.x : 2*face-target.x)-self.x));
      }
    }
    const count = rail ? 0 : laser ? 64 : 30, offset = (Math.floor(ctx.tick/12)%5)/5;
    for (let ray=0; ray<count; ray++) headings.push(TAU*(ray+offset)/count);
    const visited = new Set<number>();
    let best: Aim | null = null, bestUtility = this.outnumbered ? 28 : 39;
    for (const heading of headings) {
      const bin = Math.round(((heading%TAU+TAU)%TAU)*240); if (visited.has(bin)) continue; visited.add(bin);
      const value = targets ? this.beam(ctx,self,heading,targets) : this.shell(ctx,self,heading);
      const utility = value - Math.abs(angleDiff(self.angle,heading))*6;
      if (utility>bestUtility) { bestUtility = utility; best = {heading,value}; }
    }
    if (laser && targets && !best) {
      const count=80, phase=((Math.floor(ctx.tick/12)*0.61803398875)%1)*TAU/count;
      for (let index=0;index<count;index++) {
        const step=Math.ceil(index/2)*(index%2===0 ? 1 : -1);
        const heading=self.angle+phase+step*TAU/count, value=this.beam(ctx,self,heading,targets);
        if (value>0) return {heading,value};
      }
    }
    return best;
  }
  private sampleRay(ctx: BotContext, pos: Point, angle: number, speed: number, radius: number, duration: number, start: number, weight: number, grace = 0): Point {
    const time = Math.min(DEPTH*STEP-start, duration);
    if (time <= 0) return pos;
    const trace = this.trace(pos,angle,12,time*speed,radius,ctx.map);
    let traveled = 0, index = Math.max(1,Math.ceil(start/STEP));
    for (const seg of trace.segments) {
      while (index <= DEPTH && (index*STEP-start)*speed <= traveled+seg.dist+0.001) {
        const along = (index*STEP-start)*speed-traveled;
        if (index*STEP >= grace) this.samples[index].push({x:seg.from.x+seg.dir.x*along, y:seg.from.y+seg.dir.y*along, pad:radius+2, weight});
        index++;
      }
      traveled += seg.dist;
    }
    return trace.points[trace.points.length-1];
  }
  private forecast(ctx: BotContext): boolean {
    for (const bucket of this.samples) bucket.length = 0;
    for (const bucket of this.lanes) bucket.length = 0;
    const {self,map} = ctx;
    let active = false;
    for (const beam of ctx.chargingBeams??[]) {
      if (beam.ownerId===self.id || protection(self)>beam.remaining) continue;
      const index=clamp(Math.round(beam.remaining/STEP),1,DEPTH);
      for (let part=1;part<beam.points.length;part++) {
        const origin=part===1 ? beam : beam.points[part-1], end=beam.points[part], length=distance(origin,end);
        if (length<0.01) continue;
        const dir={x:(end.x-origin.x)/length,y:(end.y-origin.y)/length};
        const along=clamp((self.x-origin.x)*dir.x+(self.y-origin.y)*dir.y,0,length);
        if (Math.hypot(self.x-origin.x-dir.x*along,self.y-origin.y-dir.y*along)>32+RULE.speed*(beam.remaining+STEP)) continue;
        this.lanes[index].push({origin,dir,length,radius:beam.radius}); active=true;
      }
    }
    for (const bullet of ctx.bullets) {
      if (distance(self,bullet) > (bullet.speed+RULE.speed)*DEPTH*STEP+40) continue;
      const magnet=gear.magnet, owner=bullet.ownerId===self.id;
      if (bullet.capturedBy===self.id) continue;
      const immune=owner ? Math.max(0,(this.immuneUntil.get(bullet.id)??0)-ctx.time) : 0;
      if (immune>=DEPTH*STEP && !(bullet.kind==='frag' && bullet.remaining<=DEPTH*STEP)) continue;
      if (magnet && bullet.capturedBy) {
        const holder=ctx.tanks.find(tank=>tank.id===bullet.capturedBy);
        if (holder) {
          const duration=Math.min(holder.magnetRemaining??0,DEPTH*STEP);
          const start=bearing(holder,bullet), spin=(bullet.x-holder.x)*bullet.vy-(bullet.y-holder.y)*bullet.vx>=0 ? 1 : -1;
          let phase=start, pos:Point=bullet;
          for (let index=1;index<=Math.ceil(duration/STEP);index++) {
            const time=Math.min(index*STEP,duration); phase=start+spin*magnet.orbitAngularSpeed*time;
            pos={x:holder.x+holder.vx*Math.min(time,0.5)+magnet.orbitRadius*Math.cos(phase),y:holder.y+holder.vy*Math.min(time,0.5)+magnet.orbitRadius*Math.sin(phase)};
            this.samples[index].push({...pos,pad:bullet.radius+6,weight:1});
          }
          this.sampleRay(ctx,pos,phase+spin*Math.PI/2,bullet.speed,bullet.radius,bullet.remaining-duration,duration,1);
          active=true; continue;
        }
      }
      const grace=bullet.kind==='shard'?0:bullet.kind==='homing'?WEAPONS.homing.selfHitGrace:RULE.selfHitGrace;
      if (magnet && (self.magnetRemaining??0)>ctx.dt && (!owner || bullet.age>=grace) && distSq(self,bullet)<magnet.radius**2 && clear(self,bullet,bullet.radius,this.rayTile(self,map))) continue;
      active = true;
      if (bullet.kind === 'homing') {
        let pos: Point = bullet, angle = bullet.angle;
        const target = ctx.tanks.find(tank => tank.alive && tank.id === bullet.targetId && !(tank.camoRemaining??0)) ?? (owner ? this.tracks.find(track=>!this.ghosts.has(track.tank.id))?.tank : (self.camoRemaining??0)>0 ? undefined : self);
        const field = target && bfsDistanceField(cellAt(target,map),map);
        for (let index=1; index<=DEPTH && index*STEP<=bullet.remaining; index++) {
          if (target && field) {
            let toward: Point = target;
            if (!clear(pos,target,bullet.radius+1,map)) {
              const cell = cellAt(pos,map); let lowest = field[this.cell(pos,map)];
              for (const next of neighbors(cell.col,cell.row,map)) {
                const steps = field[next.row*map.cols+next.col];
                if (steps<lowest) { lowest=steps; toward=cellCenter(next.col,next.row,map); }
              }
            }
            angle += clamp(angleDiff(angle,bearing(pos,toward)),-WEAPONS.homing.turnRate*STEP,WEAPONS.homing.turnRate*STEP);
          }
          const path = traceBounces(pos,angle,3,bullet.speed*STEP,bullet.radius,this.region(pos,map));
          pos = path.points[path.points.length-1]; const dir = path.segments[path.segments.length-1].dir;
          angle = Math.atan2(dir.y,dir.x);
          if (!owner || index*STEP>=immune && index*STEP+bullet.age>=grace) this.samples[index].push({...pos,pad:bullet.radius+3,weight:1});
        }
      } else {
        const end = this.sampleRay(ctx,bullet,bullet.angle,bullet.speed,bullet.radius,bullet.remaining,0,1,owner ? Math.max(immune,grace-bullet.age) : 0);
        if (!owner && bullet.kind==='frag' && gear.frag.manualDetonateMinAge && distSq(bullet,self)<105**2 && clear(bullet,self,2,map)) {
          for (let shard=0;shard<WEAPONS.frag.shards;shard++) this.sampleRay(ctx,bullet,TAU*shard/WEAPONS.frag.shards,WEAPONS.frag.shardSpeed,WEAPONS.frag.shardRadius,0.55,Math.max(0,gear.frag.manualDetonateMinAge-bullet.age),0.52);
        }
        if (bullet.kind==='frag' && bullet.remaining<DEPTH*STEP && distance(end,self)<320) {
          for (let shard=0; shard<WEAPONS.frag.shards; shard++) this.sampleRay(ctx,end,TAU*shard/WEAPONS.frag.shards,WEAPONS.frag.shardSpeed,WEAPONS.frag.shardRadius,WEAPONS.frag.shardLife,bullet.remaining,0.93);
        }
      }
    }
    for (const mine of ctx.mines) {
      if (distance(self,mine)>205) continue;
      active = true;
      const blast=ctx.tanks.some(tank=>tank.alive && tank.id!==self.id && distSq(tank,mine)<(mine.triggerRadius+20)**2);
      for (let index=1;index<=DEPTH;index++) if (mine.armRemaining<=index*STEP && mine.age+index*STEP<mine.life) {
        this.samples[index].push({x:mine.x,y:mine.y,pad:(blast?mine.blastRadius:mine.triggerRadius)+2,weight:1.15,triggerPad:mine.triggerRadius*0.5+2});
      }
    }
    for (const enemy of ctx.enemies) {
      const range = distance(self,enemy);
      if (range>205 || enemy.fireCooldown>0.3 || enemy.chargingWeapon || this.ghosts.has(enemy.id) || !enemy.ammo && !enemy.heldWeapon && !ctx.unlimitedAmmo || enemy.heldWeapon==='mine' || Math.abs(angleDiff(enemy.angle,bearing(enemy,self)))>0.65 || !clear(enemy,self,3,map)) continue;
      const dir = unit(enemy.angle), start = {x:enemy.x+dir.x*MUZZLE_OFFSET,y:enemy.y+dir.y*MUZZLE_OFFSET};
      active = true; this.sampleRay(ctx,start,enemy.angle,RULE.shellSpeed,RULE.shellRadius,1.0,Math.max(0.06,enemy.fireCooldown),0.34);
    }
    return active;
  }
  private advance(ctx: BotContext, pos: Point, angle: number, peak: number, sum: number, drive: Drive, first: Drive, begin: number, end: number): Rollout {
    const speed = drive.throttle*(drive.throttle>=0 ? RULE.speed : RULE.reverseSpeed);
    for (let index=begin; index<=end; index++) {
      const startAngle=angle, change=turnTo(angle,drive.heading,STEP), mid=angle+change*0.55;
      angle+=change;
      const cos=Math.cos(angle), sin=Math.sin(angle);
      if (speed || change) {
        const next={x:pos.x+Math.cos(mid)*speed*STEP,y:pos.y+Math.sin(mid)*speed*STEP,angle};
        const contact=tankWallContact(next,this.region(next,ctx.map));
        const reach=Math.abs(speed)*STEP+TANK_BOUND_RADIUS*Math.abs(change)+0.1;
        if (contact.hit && (distSq(contact,pos)>reach*reach || distSq(contact,next)>reach*reach)) {
          const steps=Math.ceil(STEP/ctx.dt), dt=STEP/steps;
          let heading=startAngle;
          for (let step=0;step<steps;step++) {
            heading+=turnTo(heading,drive.heading,dt);
            const micro={x:pos.x+Math.cos(heading)*speed*dt,y:pos.y+Math.sin(heading)*speed*dt,angle:heading};
            pos=tankWallContact(micro,this.region(micro,ctx.map));
          }
        } else pos=contact;
      }
      let level=0;
      if (protection(ctx.self)<index*STEP) for (const hazard of this.samples[index]) {
        const deltaX=hazard.x-pos.x, deltaY=hazard.y-pos.y;
        if (Math.abs(deltaX)>57 || Math.abs(deltaY)>57) continue;
        const hullMargin=Math.max(Math.abs(deltaX*cos+deltaY*sin)-14.5,Math.abs(deltaY*cos-deltaX*sin)-13.5);
        const margin=hazard.triggerPad===undefined ? hullMargin-hazard.pad : Math.min(Math.hypot(deltaX,deltaY)-hazard.pad,hullMargin-hazard.triggerPad);
        if (margin>=19) continue;
        const cost=margin<=0 ? 175+Math.min(18,-margin)*5 : 73*Math.exp(-margin*0.20);
        level=Math.max(level,cost*hazard.weight);
      }
      for (const lane of this.lanes[index]) {
        const {origin,dir,length,radius}=lane, along=clamp((pos.x-origin.x)*dir.x+(pos.y-origin.y)*dir.y,0,length);
        const separation=Math.hypot(pos.x-origin.x-dir.x*along,pos.y-origin.y-dir.y*along);
        const halfWidth=14.5*Math.abs(dir.x*sin-dir.y*cos)+13.5*Math.abs(dir.x*cos+dir.y*sin);
        const margin=separation-halfWidth-radius-2;
        if (margin<15) level=Math.max(level,margin<=0 ? 470-8*margin : 180*Math.exp(-margin*0.22));
      }
      const weighted=level/(1+index*STEP*1.3);
      peak=Math.max(peak,weighted); sum+=weighted;
    }
    return {pos,angle,peak,sum,first,score:peak+sum*0.11};
  }
  private risk(ctx: BotContext, drive: Drive): number {
    return this.advance(ctx,ctx.self,ctx.self.angle,0,0,drive,drive,1,DEPTH).score;
  }
  private escape(ctx: BotContext, preferred: Drive, incumbent: Drive, limit: number): Drive {
    let beam: Rollout[]=[{pos:ctx.self,angle:ctx.self.angle,peak:0,sum:0,first:preferred,score:0}];
    const width=5, block=6;
    let best=limit, selected=incumbent;
    for (let begin=1;begin<=DEPTH;begin+=block) {
      const end=Math.min(DEPTH,begin+block-1), options: Rollout[]=[];
      for (const state of beam) {
        const controls: Drive[]=[preferred,incumbent,{heading:preferred.heading,throttle:0}];
        for (const throttle of [1,-1]) for (const offset of [0,1.08,-1.08]) {
          controls.push({heading:state.angle+offset,throttle});
        }
        for (const drive of controls) {
          const first=begin===1 ? drive : state.first;
          const next=this.advance(ctx,state.pos,state.angle,state.peak,state.sum,drive,first,begin,end);
          next.score+=2.4*Math.abs(angleDiff(preferred.heading,first.heading))+2*Math.abs(preferred.throttle-first.throttle)+4;
          if (next.score>=best) continue;
          if (end===DEPTH) {best=next.score;selected=first;} else options.push(next);
        }
      }
      if (!options.length) break;
      options.sort((left,right)=>left.score-right.score);
      beam=[];
      for (const option of options) {
        if (beam.some(other=>distSq(option.pos,other.pos)<10*10 && Math.abs(angleDiff(option.angle,other.angle))<0.58)) continue;
        beam.push(option); if (beam.length>=width) break;
      }
    }
    return selected;
  }
  private move(ctx: BotContext): Drive {
    const {self} = ctx, focus = this.tracks[0];
    const route = bearing(self,this.waypoint);
    const attack = this.aim && (!(self.camoRemaining??0) || this.aim.value>98 || self.heldWeapon==='railgun') && (!this.collecting || (focus && focus.range<190) || this.aim.value>140) && (self.heldWeapon || self.ammo || ctx.unlimitedAmmo);
    let preferred: Drive = {heading:route,throttle:focus ? 1 : 0};
    if (!focus) preferred.heading=self.angle;
    else if (attack && this.aim) {
      const orbiting=(self.magnetRemaining??0)>0.6 && ctx.bullets.some(bullet=>bullet.capturedBy===self.id);
      const distanceGoal = orbiting ? 40 : protection(self)>0.65 ? 48 : self.hasShield ? 68 : (this.outnumbered ? 95 : ctx.enemies.length>1 ? 180 : 133);
      const direct = Math.abs(angleDiff(this.aim.heading,bearing(self,focus.tank))) < 0.62;
      const backing = focus.range < distanceGoal && Math.abs(angleDiff(focus.tank.angle,bearing(focus.tank,self))) < 0.95;
      preferred = {heading:this.aim.heading,throttle:backing ? -1 : (direct && focus.range>distanceGoal+(orbiting?5:45) && Math.abs(angleDiff(route,this.aim.heading))<0.7 ? 0.85 : 0)};
    } else if (Math.abs(angleDiff(self.angle,route))>1.05) preferred.throttle=0.15;
    if (!this.forecast(ctx)) { this.evading=false; return preferred; }
    const base = this.risk(ctx,preferred);
    if (base<13) { this.evading=false; return preferred; }
    let best = base, selected=preferred;
    const compare = (candidate: Drive) => {
      const deviation = Math.abs(angleDiff(preferred.heading,candidate.heading));
      const cost = this.risk(ctx,candidate)+2.4*deviation+2*Math.abs(preferred.throttle-candidate.throttle)
        +(this.evading ? 1.5*Math.abs(angleDiff(this.motion.heading,candidate.heading)) : 0);
      if (cost < best) { best=cost; selected=candidate; }
    };
    compare({heading:preferred.heading,throttle:0});
    for (const throttle of [1,-1]) {
      compare({heading:preferred.heading,throttle}); compare({heading:route,throttle});
      for (const offset of [0,0.5,-0.5,1.05,-1.05,1.65,-1.65,2.4,-2.4]) compare({heading:self.angle+offset,throttle});
    }
    if (best>120 && (this.format==='duel' || this.format==='crowd')) selected=this.escape(ctx,preferred,selected,best);
    this.evading=selected!==preferred;
    return selected;
  }
  private detonate(ctx: BotContext, pose: TankPose, frags: Bullet[]): boolean {
    const weapon=WEAPONS.frag, speed=weapon.shardSpeed, {self,map}=ctx;
    if (!ctx.enemies.some(tank=>!this.ghosts.has(tank.id) && frags.some(frag=>distSq(frag,tank)<160**2))) return false;
    let reward=0;
    for (const frag of frags) {
      const candidates=ctx.tanks.filter(tank=>tank.alive && distSq(tank,frag)<245**2).map(tank=>{
        const owner=tank.id===self.id, range=distance(frag,tank), eta=Math.min(1.05,range/speed);
        return {tank,owner,pose:owner ? pose : this.predict(tank,eta,map),future:owner ? this.predict(self,eta,map) : undefined};
      });
      let burst=0;
      for (let shard=0;shard<weapon.shards;shard++) {
        const path=this.trace(frag,TAU*shard/weapon.shards,2,205,weapon.shardRadius,map);
        let traveled=0;
        for (const seg of path.segments) {
          for (const victim of candidates) {
            const hit=sweepTank(seg.from,seg.dir,seg.dist,weapon.shardRadius,victim.pose);
            const futureHit=victim.future && sweepTank(seg.from,seg.dir,seg.dist,weapon.shardRadius,victim.future);
            if (!hit.hit && !futureHit?.hit) continue;
            const eta=(traveled+(hit.hit ? hit.dist : futureHit!.dist))/speed;
            if (protection(victim.tank)>eta+ctx.dt || (victim.tank.magnetRemaining??0)>eta+0.12) continue;
            if (victim.owner || !ctx.enemies.some(enemy=>enemy.id===victim.tank.id)) {
              if (eta<0.62 || victim.owner && eta<0.9 && this.motion.throttle===0) return false;
            } else if (!this.ghosts.has(victim.tank.id) && eta<roundLimit-ctx.time) {
              burst=Math.max(burst,140-eta*100-seg.bounceIndex*18-(victim.tank.hasShield?18:0));
            }
          }
          traveled+=seg.dist;
        }
      }
      reward+=burst;
    }
    return reward>((self.camoRemaining??0)>0.3 ? 102 : 62);
  }
  private trigger(ctx: BotContext, pose: TankPose): boolean {
    const {self,map} = ctx, dir = unit(pose.angle), nearest=this.tracks[0];
    if (!nearest || !ctx.enemies.length || self.fireCooldown>ctx.dt+1e-8) return false;
    const camo=(self.camoRemaining??0)>0.35;
    if (self.heldWeapon==='laser' || self.heldWeapon==='railgun') {
      const delay=chargeTime(self.heldWeapon);
      if (roundLimit-ctx.time<=delay || this.beam(ctx,pose,pose.angle,this.beamTargets(ctx,self.heldWeapon))<=(camo?105:45)) return false;
      if (delay<=0 || protection(self)>delay) return true;
      this.forecast(ctx);
      const stop={heading:pose.angle,throttle:0};
      return this.advance(ctx,pose,pose.angle,0,0,stop,stop,1,Math.ceil(delay/STEP)).score < (self.hasShield?180:82);
    }
    if (self.heldWeapon==='mine') {
      if (camo || (nearest.tank.divineShieldRemaining??0)>1 && nearest.range<90) return false;
      if (this.motion.throttle<0.7 || Math.abs(angleDiff(pose.angle,this.motion.heading))>0.38 || this.evading) return false;
      if (protection(self)<WEAPONS.mine.armDelay) {
        let nearby=0;
        for (const bullet of ctx.bullets) if (!bullet.capturedBy && (this.immuneUntil.get(bullet.id)??0)<=ctx.time &&
          distSq(pose,bullet)<(bullet.speed*WEAPONS.mine.armDelay+TANK_BOUND_RADIUS)**2 && ++nearby>=2) return false;
      }
      if (sweepWall(pose,dir,64,18,map).hit || ctx.mines.some(mine=>distSq(mine,pose)<95**2)) return false;
      return nearest.range<400 || self.heldCharges===3;
    }
    if (self.heldWeapon==='homing') {
      if (camo && nearest.range>155 || !ctx.enemies.some(tank=>!this.ghosts.has(tank.id) && (tank.magnetRemaining??0)<distance(self,tank)/WEAPONS.homing.speed)) return false;
      return nearest.range<850 && !sweepWall(pose,dir,63,WEAPONS.homing.radius,map).hit &&
        Math.abs(angleDiff(pose.angle,bearing(pose,this.waypoint)))<0.7;
    }
    if ((!ctx.unlimitedAmmo && !self.ammo && !self.heldWeapon) || nearest.range>575) return false;
    const angles = self.activeBuff==='triple' && !self.heldWeapon ? WEAPONS.triple.scatter : [0];
    let value = 0;
    for (const offset of angles) {
      const score = this.shell(ctx,pose,pose.angle+offset);
      if (score<0) return false;
      value=Math.max(value,score);
    }
    if (camo) return value>100;
    if (this.outnumbered && self.ammo>=4 && !self.heldWeapon) return value>37;
    return value > (roundLimit-ctx.time<9 ? 38 : ctx.unlimitedAmmo || self.activeBuff==='rapid' ? 43 : self.ammo<=2 && !self.heldWeapon ? 80 : 55);
  }
  decide(ctx: BotContext): Decision {
    const {self} = ctx;
    if (!self.alive) return {};
    if ((self.magnetRemaining??0)>0) for (const bullet of ctx.bullets) {
      if (bullet.capturedBy===self.id) this.immuneUntil.set(bullet.id,ctx.time+(gear.magnet?.releaseImmunity??0));
    }
    if (ctx.tick%60===1) for (const [id,until] of this.immuneUntil) if (until<=ctx.time) this.immuneUntil.delete(id);
    if (self.chargingWeapon) { this.lastFire=false; return {fire:false,turn:0,throttle:0}; }
    if (this.lastCount<0) {
      const rivals=ctx.enemies;
      const coordinated=rivals.length>=5 && rivals[0].team!==undefined && rivals.every(enemy=>enemy.team===rivals[0].team);
      this.format=coordinated ? 'siege' : ctx.tanks.length<=2 ? 'duel' : ctx.tanks.length<=4 ? 'skirmish' : 'crowd';
    }
    this.outnumbered=this.format==='siege' && ctx.enemies.length>=5;
    const changed = this.lastCount!==ctx.enemies.length || this.lastWeapon!==self.heldWeapon;
    if (ctx.tick%12===1 || changed) {
      this.navigate(ctx); this.aim = this.selectAim(ctx);
    }
    const urgent=this.format==='skirmish' && ctx.tick%4===3 && ctx.bullets.some(bullet=>
      distSq(bullet,self)<88*88 && (bullet.ownerId!==self.id || bullet.age>RULE.selfHitGrace));
    const warnings=ctx.chargingBeams?.length??0;
    if (ctx.tick%4===1 || changed || urgent || warnings!==this.lastWarnings) this.motion = this.move(ctx);
    this.lastWarnings=warnings;
    this.lastCount=ctx.enemies.length; this.lastWeapon=self.heldWeapon;
    const rotation = turnTo(self.angle,this.motion.heading,ctx.dt), angle = self.angle+rotation;
    const speed = this.motion.throttle*(this.motion.throttle>=0 ? RULE.speed : RULE.reverseSpeed);
    let fire = false;
    const remoteAge=gear.frag.manualDetonateMinAge;
    const frags=remoteAge===undefined ? [] : ctx.bullets.filter(bullet=>bullet.ownerId===self.id && bullet.kind==='frag' && !bullet.capturedBy);
    if (ctx.enemies.length && (frags.length || self.fireCooldown<=ctx.dt+1e-8) && (ctx.tick%3===1 || changed)) {
      const next = {x:self.x+Math.cos(angle)*speed*ctx.dt,y:self.y+Math.sin(angle)*speed*ctx.dt,angle};
      const contact = tankWallContact(next,this.region(next,ctx.map));
      const pose={x:contact.x,y:contact.y,angle};
      if (frags.length) {
        const armed=frags.filter(frag=>frag.age>=remoteAge!);
        fire=!this.lastFire && armed.length>0 && this.detonate(ctx,pose,armed);
      } else fire=this.trigger(ctx,pose);
    }
    this.lastFire=fire;
    return {turn:rotation/(RULE.turn*ctx.dt), throttle:this.motion.throttle, fire};
  }
}
