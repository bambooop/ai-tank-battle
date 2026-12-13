import { TankSimulation } from '../engine/simulation.ts';
import { CONTEST_PROFILE, WEAPONS } from '../engine/rules.ts';
import type { CamoGhostObservation, RoundEvent, Tank } from '../engine/types.ts';
import { drawWeaponBadgeCanvas, roundedRectPath } from './icons.ts';

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  color: string;
  age: number;
  life: number;
  kind: 'spark' | 'debris' | 'ring';
  angle: number;
  spin: number;
}

const TEAM_FACTION_COLORS: Readonly<Record<string, { stroke: string; label: string }>> = {
  team_red: { stroke: '#ef4444', label: '红' },
  team_blue: { stroke: '#3b82f6', label: '蓝' },
  team_green: { stroke: '#10b981', label: '绿' },
  team_gold: { stroke: '#f59e0b', label: '黄' },
};

export class ArenaCanvasRenderer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private particles: Particle[] = [];
  public showDebug = false;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D Canvas context unavailable');
    this.ctx = ctx;
  }

  clearEffects(): void {
    this.particles = [];
  }

  ingestEvents(events: readonly RoundEvent[]): void {
    for (const ev of events) {
      if (ev.type === 'charge_start') {
        const color = ev.kind === 'railgun' ? WEAPONS.railgun.color : WEAPONS.laser.color;
        this.particles.push({
          x: ev.x,
          y: ev.y,
          vx: 0,
          vy: 0,
          size: ev.kind === 'railgun' ? 34 : 24,
          color,
          age: 0,
          life: 0.25,
          kind: 'ring',
          angle: 0,
          spin: 0,
        });
      } else if (ev.type === 'fire') {
        const color =
          ev.kind === 'railgun'
            ? WEAPONS.railgun.color
            : ev.kind === 'laser'
            ? WEAPONS.laser.color
            : ev.kind === 'homing'
            ? WEAPONS.homing.color
            : ev.kind === 'frag'
            ? WEAPONS.frag.color
            : '#f59f00';
        const count = ev.kind === 'railgun' ? 14 : 5;
        for (let i = 0; i < count; i++) {
          const spread = (Math.random() - 0.5) * 0.9;
          const spd = (ev.kind === 'railgun' ? 85 : 45) + Math.random() * 90;
          this.particles.push({
            x: ev.x,
            y: ev.y,
            vx: Math.cos(ev.angle + spread) * spd,
            vy: Math.sin(ev.angle + spread) * spd,
            size: (ev.kind === 'railgun' ? 3.2 : 2.2) + Math.random() * 2,
            color,
            age: 0,
            life: 0.16 + Math.random() * 0.1,
            kind: 'spark',
            angle: 0,
            spin: 0,
          });
        }
      } else if (ev.type === 'bounce') {
        for (let i = 0; i < 3; i++) {
          const a = Math.random() * Math.PI * 2;
          const spd = 30 + Math.random() * 55;
          this.particles.push({
            x: ev.x,
            y: ev.y,
            vx: Math.cos(a) * spd,
            vy: Math.sin(a) * spd,
            size: 1.8,
            color: '#5c606e',
            age: 0,
            life: 0.14,
            kind: 'spark',
            angle: 0,
            spin: 0,
          });
        }
      } else if (ev.type === 'pickup') {
        this.particles.push({
          x: ev.x,
          y: ev.y,
          vx: 0,
          vy: 0,
          size: 32,
          color: WEAPONS[ev.weapon].color,
          age: 0,
          life: 0.32,
          kind: 'ring',
          angle: 0,
          spin: 0,
        });
      } else if (ev.type === 'divine_block') {
        this.particles.push({
          x: ev.x,
          y: ev.y,
          vx: 0,
          vy: 0,
          size: 36,
          color: WEAPONS.divineShield.color,
          age: 0,
          life: 0.24,
          kind: 'ring',
          angle: 0,
          spin: 0,
        });
        for (let i = 0; i < 6; i++) {
          const a = (i / 6) * Math.PI * 2 + Math.random() * 0.4;
          const spd = 70 + Math.random() * 60;
          this.particles.push({
            x: ev.x,
            y: ev.y,
            vx: Math.cos(a) * spd,
            vy: Math.sin(a) * spd,
            size: 2.6,
            color: '#fbbf24',
            age: 0,
            life: 0.24,
            kind: 'spark',
            angle: 0,
            spin: 0,
          });
        }
      } else if (ev.type === 'shield_break') {
        this.particles.push({
          x: ev.x,
          y: ev.y,
          vx: 0,
          vy: 0,
          size: 40,
          color: WEAPONS.shield.color,
          age: 0,
          life: 0.3,
          kind: 'ring',
          angle: 0,
          spin: 0,
        });
        for (let i = 0; i < 12; i++) {
          const a = (i / 12) * Math.PI * 2;
          const spd = 80 + Math.random() * 90;
          this.particles.push({
            x: ev.x,
            y: ev.y,
            vx: Math.cos(a) * spd,
            vy: Math.sin(a) * spd,
            size: 3,
            color: '#6ecbf5',
            age: 0,
            life: 0.35,
            kind: 'spark',
            angle: 0,
            spin: 0,
          });
        }
      } else if (ev.type === 'frag_explode' || ev.type === 'mine_explode') {
        const color = ev.type === 'frag_explode' ? WEAPONS.frag.color : '#e8590c';
        this.particles.push({
          x: ev.x,
          y: ev.y,
          vx: 0,
          vy: 0,
          size: ev.type === 'mine_explode' ? 46 : 36,
          color,
          age: 0,
          life: 0.36,
          kind: 'ring',
          angle: 0,
          spin: 0,
        });
        for (let i = 0; i < 16; i++) {
          const a = Math.random() * Math.PI * 2;
          const spd = 60 + Math.random() * 140;
          this.particles.push({
            x: ev.x,
            y: ev.y,
            vx: Math.cos(a) * spd,
            vy: Math.sin(a) * spd,
            size: 3 + Math.random() * 3,
            color: i % 2 === 0 ? color : '#282a32',
            age: 0,
            life: 0.35 + Math.random() * 0.2,
            kind: 'debris',
            angle: Math.random() * 6,
            spin: (Math.random() - 0.5) * 14,
          });
        }
      } else if (ev.type === 'kill') {
        this.particles.push({
          x: ev.x,
          y: ev.y,
          vx: 0,
          vy: 0,
          size: 52,
          color: ev.color === '#ffffff' ? '#282a32' : ev.color,
          age: 0,
          life: 0.42,
          kind: 'ring',
          angle: 0,
          spin: 0,
        });
        for (let i = 0; i < 24; i++) {
          const a = Math.random() * Math.PI * 2;
          const spd = 55 + Math.random() * 175;
          this.particles.push({
            x: ev.x,
            y: ev.y,
            vx: Math.cos(a) * spd,
            vy: Math.sin(a) * spd,
            size: 3.5 + Math.random() * 4.5,
            color: i % 3 === 0 ? '#23293f' : i % 3 === 1 ? ev.color : '#f76707',
            age: 0,
            life: 0.45 + Math.random() * 0.35,
            kind: 'debris',
            angle: Math.random() * 6,
            spin: (Math.random() - 0.5) * 16,
          });
        }
      }
    }
    if (this.particles.length > 280) {
      this.particles.splice(0, this.particles.length - 280);
    }
  }

  updateParticles(dt: number): void {
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.age += dt;
      if (p.age >= p.life) {
        this.particles.splice(i, 1);
        continue;
      }
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vx *= 1 - Math.min(0.95, 3.2 * dt);
      p.vy *= 1 - Math.min(0.95, 3.2 * dt);
      p.angle += p.spin * dt;
    }
  }

  render(sim: TankSimulation): void {
    const map = sim.map;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = this.canvas.getBoundingClientRect();
    const targetW = Math.max(320, Math.round(rect.width * dpr));
    const targetH = Math.max(160, Math.round(rect.height * dpr));

    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }

    const ctx = this.ctx;
    ctx.save();
    ctx.clearRect(0, 0, targetW, targetH);

    // Warm cream background matching video (#f2f1ec)
    ctx.fillStyle = '#f2f1ec';
    ctx.fillRect(0, 0, targetW, targetH);

    // Uniform fit transform from logical (1280x640) to canvas pixels with small breathing pad
    const pad = 6 * dpr;
    const scaleX = (targetW - pad * 2) / map.width;
    const scaleY = (targetH - pad * 2) / map.height;
    const scale = Math.min(scaleX, scaleY);
    const offsetX = (targetW - map.width * scale) / 2;
    const offsetY = (targetH - map.height * scale) / 2;

    ctx.translate(offsetX, offsetY);
    ctx.scale(scale, scale);

    // 1) Dead tank markers (translucent grey circle with X matching video)
    for (const dm of sim.getDeadMarkers()) {
      ctx.save();
      ctx.translate(dm.x, dm.y);
      ctx.fillStyle = 'rgba(138, 142, 150, 0.28)';
      ctx.beginPath();
      ctx.arc(0, 0, 15.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = 'rgba(82, 86, 94, 0.58)';
      ctx.lineWidth = 2.0;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(-4.5, -4.5);
      ctx.lineTo(4.5, 4.5);
      ctx.moveTo(4.5, -4.5);
      ctx.lineTo(-4.5, 4.5);
      ctx.stroke();
      ctx.restore();
    }

    // 2) Floor Pickups (rounded white-fill colored badges)
    for (const p of sim.getPickups()) {
      const blink = p.remaining < 4 ? 0.55 + 0.45 * Math.abs(Math.sin(sim.time * 9)) : 1;
      const pulse = 1 + Math.sin(sim.time * 4 + p.id) * 0.04;
      drawWeaponBadgeCanvas(ctx, p.type, p.x, p.y, 26 * pulse, blink);
    }

    // 3) Placed Mines (dark circular body with glowing orange-red ring & core)
    for (const m of sim.getMines()) {
      ctx.save();
      ctx.translate(m.x, m.y);
      ctx.fillStyle = '#283044';
      ctx.beginPath();
      ctx.arc(0, 0, 8.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = m.armed ? '#e8590c' : 'rgba(232, 89, 12, 0.45)';
      ctx.lineWidth = 2.0;
      ctx.stroke();

      const glow = m.armed ? 0.7 + 0.3 * Math.sin(sim.time * 12 + m.id) : 0.3;
      ctx.fillStyle = `rgba(255, 59, 48, ${glow})`;
      ctx.beginPath();
      ctx.arc(0, 0, 3.6, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // 4) Maze walls (#282a32 crisp dark charcoal with rounded caps)
    ctx.strokeStyle = '#282a32';
    ctx.lineWidth = map.wallRadius * 2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    for (const w of map.walls) {
      ctx.moveTo(w.x1, w.y1);
      ctx.lineTo(w.x2, w.y2);
    }
    ctx.stroke();

    // 5) Optional AI Debug Overlay
    if (this.showDebug) {
      this.renderDebugOverlay(ctx, sim);
    }

    // 5.5) Camouflage frozen decoys (what enemy AIs see!)
    for (const g of sim.getCamoGhosts()) {
      this.renderCamoGhost(ctx, g, sim.time);
    }

    // 6) Charging warning beams (Laser 0.35s pink dashed / Railgun 0.45s thick blue warning)
    for (const cb of sim.getChargingBeams()) {
      if (cb.points.length < 2) continue;
      const frac = 1 - cb.remaining / Math.max(0.01, cb.duration);
      const pulse = 0.55 + 0.45 * Math.abs(Math.sin(sim.time * 26));
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      if (cb.kind === 'railgun') {
        // Thick translucent blue warning corridor + crisp dashed core
        ctx.strokeStyle = `rgba(37, 99, 235, ${0.14 + 0.22 * frac * pulse})`;
        ctx.lineWidth = cb.radius * 2;
        ctx.beginPath();
        ctx.moveTo(cb.points[0].x, cb.points[0].y);
        for (let i = 1; i < cb.points.length; i++) ctx.lineTo(cb.points[i].x, cb.points[i].y);
        ctx.stroke();

        ctx.setLineDash([10, 8]);
        ctx.lineDashOffset = -sim.time * 90;
        ctx.strokeStyle = `rgba(37, 99, 235, ${0.65 + 0.35 * pulse})`;
        ctx.lineWidth = 2.6;
        ctx.stroke();
      } else {
        ctx.setLineDash([7, 6]);
        ctx.lineDashOffset = -sim.time * 80;
        ctx.strokeStyle = `rgba(223, 32, 92, ${0.48 + 0.45 * frac * pulse})`;
        ctx.lineWidth = 2.0 + frac * 1.4;
        ctx.beginPath();
        ctx.moveTo(cb.points[0].x, cb.points[0].y);
        for (let i = 1; i < cb.points.length; i++) ctx.lineTo(cb.points[i].x, cb.points[i].y);
        ctx.stroke();
      }
      ctx.restore();
    }

    // 7) Fired Laser & Railgun beam trails
    for (const l of sim.getLasers()) {
      const t = 1 - l.age / l.duration;
      if (l.points.length < 2) continue;
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(l.points[0].x, l.points[0].y);
      for (let i = 1; i < l.points.length; i++) ctx.lineTo(l.points[i].x, l.points[i].y);

      if (l.kind === 'railgun') {
        // 4x-width electric blue piercing railgun beam
        ctx.strokeStyle = `rgba(37, 99, 235, ${t * 0.28})`;
        ctx.lineWidth = 34 * t;
        ctx.stroke();
        ctx.strokeStyle = `rgba(59, 130, 246, ${t * 0.85})`;
        ctx.lineWidth = l.radius * 2 * t;
        ctx.stroke();
        ctx.strokeStyle = `rgba(224, 242, 254, ${t})`;
        ctx.lineWidth = 6.5 * t;
        ctx.stroke();
      } else {
        ctx.strokeStyle = `rgba(223, 32, 92, ${t * 0.35})`;
        ctx.lineWidth = 11 * t;
        ctx.stroke();
        ctx.strokeStyle = `rgba(255, 64, 120, ${t})`;
        ctx.lineWidth = 3.6 * t;
        ctx.stroke();
        ctx.strokeStyle = `rgba(255, 235, 240, ${t * 0.9})`;
        ctx.lineWidth = 1.4 * t;
        ctx.stroke();
      }
      ctx.restore();
    }

    // 8) Bullets (Episode 6: tank-colored shells + Magnet capture halo)
    const trails = sim.getBulletTrails();
    for (const b of sim.getBullets()) {
      const shellFill = b.ownerColor === '#ffffff' ? '#f8f9fa' : b.ownerColor;
      const shellStroke = b.capturedBy ? WEAPONS.magnet.color : '#1f232e';

      if (b.capturedBy) {
        ctx.save();
        ctx.strokeStyle = 'rgba(124, 58, 237, 0.55)';
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.arc(b.x, b.y, b.radius + 3.2, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }

      if (b.kind === 'homing') {
        const tr = trails.get(b.id);
        if (tr && tr.length > 1) {
          ctx.save();
          ctx.strokeStyle = `${shellFill}55`;
          ctx.lineWidth = 3.2;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(tr[0].x, tr[0].y);
          for (let i = 1; i < tr.length; i++) ctx.lineTo(tr[i].x, tr[i].y);
          ctx.stroke();
          ctx.restore();
        }
        ctx.save();
        ctx.translate(b.x, b.y);
        ctx.rotate(b.angle);
        ctx.fillStyle = shellFill;
        ctx.strokeStyle = shellStroke;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(7.5, 0);
        ctx.lineTo(-5, -4.2);
        ctx.lineTo(-2.5, 0);
        ctx.lineTo(-5, 4.2);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      } else if (b.kind === 'frag') {
        const pulse = 1 + 0.2 * Math.sin(sim.time * 24);
        ctx.save();
        ctx.translate(b.x, b.y);
        ctx.fillStyle = shellFill;
        ctx.strokeStyle = WEAPONS.frag.color;
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.arc(0, 0, b.radius * pulse, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(0, 0, 1.6, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      } else if (b.kind === 'shard') {
        ctx.save();
        ctx.translate(b.x, b.y);
        ctx.rotate(b.angle);
        ctx.fillStyle = shellFill;
        ctx.strokeStyle = '#1f232e';
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.moveTo(4.2, 0);
        ctx.lineTo(-3, -2.2);
        ctx.lineTo(-3, 2.2);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      } else {
        // Episode 6: Tank-colored shell with crisp dark outline for instant ownership readability
        ctx.save();
        ctx.fillStyle = shellFill;
        ctx.strokeStyle = shellStroke;
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.arc(b.x, b.y, b.radius + 0.3, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
    }

    // 9) Living Tanks
    for (const t of sim.getTanks()) {
      if (!t.alive) continue;
      this.renderTank(ctx, t, sim.time);
    }

    // 10) Particles (sparks, rings, debris)
    for (const p of this.particles) {
      const alpha = Math.max(0, 1 - p.age / p.life);
      ctx.save();
      ctx.globalAlpha = alpha;
      if (p.kind === 'ring') {
        const rad = p.size * (0.25 + 0.85 * (p.age / p.life));
        ctx.strokeStyle = p.color;
        ctx.lineWidth = 3.5 * alpha;
        ctx.beginPath();
        ctx.arc(p.x, p.y, rad, 0, Math.PI * 2);
        ctx.stroke();
      } else if (p.kind === 'debris') {
        ctx.translate(p.x, p.y);
        ctx.rotate(p.angle);
        ctx.fillStyle = p.color;
        ctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size * 0.72);
      } else {
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // 11) Floating name labels & held-weapon icons above tanks
    const allTanks = sim.getTanks();
    const isCrowded = allTanks.length > 6;
    for (const t of allTanks) {
      if (!t.alive) continue;
      this.renderTankLabel(ctx, t, map.width, map.height, isCrowded);
    }

    // 12) Unlimited Ammo overdrive indicator (t >= 70s)
    if (sim.unlimitedAmmo) {
      ctx.save();
      const pulse = 0.75 + 0.25 * Math.sin(sim.time * 6);
      ctx.fillStyle = `rgba(214, 69, 58, ${0.88 * pulse})`;
      roundedRectPath(ctx, map.width / 2 - 68, 10, 136, 24, 12);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.font = '700 12px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('⚡ 无限火力阶段', map.width / 2, 22);
      ctx.restore();
    }

    ctx.restore();
  }

  private renderCamoGhost(
    ctx: CanvasRenderingContext2D,
    g: CamoGhostObservation,
    time: number
  ): void {
    ctx.save();
    ctx.translate(g.x, g.y);

    // Subtle dashed decoy ring
    ctx.save();
    ctx.strokeStyle = 'rgba(101, 163, 13, 0.55)';
    ctx.lineWidth = 1.6;
    ctx.setLineDash([4, 4]);
    ctx.lineDashOffset = time * 16;
    ctx.beginPath();
    ctx.arc(0, 0, 21, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    ctx.globalAlpha = 0.28;
    ctx.rotate(g.angle);
    ctx.fillStyle = '#23293f';
    roundedRectPath(ctx, -14.5, -13.5, 29, 5.5, 2.2);
    ctx.fill();
    roundedRectPath(ctx, -14.5, 8.0, 29, 5.5, 2.2);
    ctx.fill();
    ctx.fillStyle = g.color;
    ctx.strokeStyle = '#23293f';
    ctx.lineWidth = 2;
    roundedRectPath(ctx, -12, -8.5, 24, 17, 3.5);
    ctx.fill();
    ctx.stroke();
    roundedRectPath(ctx, 2, -2.8, CONTEST_PROFILE.barrelLength - 2, 5.6, 2.0);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(-1, 0, 6.8, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  private renderTank(ctx: CanvasRenderingContext2D, t: Tank, time: number): void {
    ctx.save();
    ctx.translate(t.x, t.y);

    // Magnet 1-cell capture field ring (purple dashed aura + countdown arc)
    if (t.magnetRemaining > 0) {
      const frac = Math.max(0, t.magnetRemaining / WEAPONS.magnet.duration);
      ctx.save();
      ctx.fillStyle = 'rgba(124, 58, 237, 0.06)';
      ctx.beginPath();
      ctx.arc(0, 0, WEAPONS.magnet.radius, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = 'rgba(124, 58, 237, 0.42)';
      ctx.lineWidth = 1.8;
      ctx.setLineDash([6, 6]);
      ctx.lineDashOffset = -time * 32;
      ctx.beginPath();
      ctx.arc(0, 0, WEAPONS.magnet.radius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.strokeStyle = WEAPONS.magnet.color;
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.arc(0, 0, 24.5, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * frac);
      ctx.stroke();
      ctx.restore();
    }

    // Divine Shield 3s golden absolute invulnerability aura (stacks visibly outside single-hit shield!)
    if (t.divineShieldRemaining > 0) {
      const frac = Math.max(0, t.divineShieldRemaining / WEAPONS.divineShield.duration);
      const pulse = 1 + Math.sin(time * 11) * 0.06;
      ctx.save();
      ctx.fillStyle = 'rgba(245, 158, 11, 0.16)';
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.92)';
      ctx.lineWidth = 3.0;
      ctx.beginPath();
      ctx.arc(0, 0, 27 * pulse, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = '#fef3c7';
      ctx.lineWidth = 2.0;
      ctx.beginPath();
      ctx.arc(0, 0, 27 * pulse, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * frac);
      ctx.stroke();
      ctx.restore();
    }

    // Single-hit Shield protective halo
    if (t.hasShield) {
      const pulse = 1 + Math.sin(time * 7) * 0.05;
      ctx.save();
      ctx.fillStyle = 'rgba(46, 168, 230, 0.14)';
      ctx.strokeStyle = 'rgba(46, 168, 230, 0.85)';
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.arc(0, 0, 22.5 * pulse, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    // Camouflage countdown ring
    if (t.camoRemaining > 0) {
      const frac = Math.max(0, t.camoRemaining / WEAPONS.camouflage.duration);
      ctx.save();
      ctx.strokeStyle = WEAPONS.camouflage.color;
      ctx.lineWidth = 2.2;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.arc(0, 0, 21.5, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * frac);
      ctx.stroke();
      ctx.restore();
    }

    // Timed buff (rapid / triple) countdown arc
    if (t.activeBuff) {
      const maxDur =
        t.activeBuff === 'rapid' ? WEAPONS.rapid.duration : WEAPONS.triple.duration;
      const frac = Math.max(0, t.buffRemaining / maxDur);
      ctx.save();
      ctx.strokeStyle = WEAPONS[t.activeBuff].color;
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.arc(0, 0, 20.5, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * frac);
      ctx.stroke();
      ctx.restore();
    }

    // Charging lock ring (Laser / Railgun)
    if (t.chargingWeapon) {
      const maxDur =
        t.chargingWeapon === 'railgun' ? WEAPONS.railgun.chargeTime : WEAPONS.laser.chargeTime;
      const frac = 1 - Math.max(0, t.chargingRemaining / maxDur);
      const col = t.chargingWeapon === 'railgun' ? WEAPONS.railgun.color : WEAPONS.laser.color;
      ctx.save();
      ctx.strokeStyle = col;
      ctx.lineWidth = 3.2;
      ctx.beginPath();
      ctx.arc(0, 0, 18 + frac * 6, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * frac);
      ctx.stroke();
      ctx.restore();
    }

    // Faction team ring under tank (for Multi-Team Battle clarity)
    const faction = t.team ? TEAM_FACTION_COLORS[t.team] : undefined;
    if (faction) {
      ctx.save();
      ctx.strokeStyle = faction.stroke;
      ctx.fillStyle = `${faction.stroke}22`;
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.arc(0, 0, 19.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    if (t.camoRemaining > 0) {
      ctx.globalAlpha = 0.52;
    }

    ctx.rotate(t.angle);

    // Subtle ground shadow
    ctx.fillStyle = 'rgba(20, 24, 34, 0.14)';
    roundedRectPath(ctx, -14, -12, 30, 27, 5);
    ctx.fill();

    // Left & Right Treads (#23293f with subtle tread teeth)
    ctx.fillStyle = '#23293f';
    roundedRectPath(ctx, -14.5, -13.5, 29, 5.5, 2.2);
    ctx.fill();
    roundedRectPath(ctx, -14.5, 8.0, 29, 5.5, 2.2);
    ctx.fill();

    // Tread notch details
    ctx.fillStyle = 'rgba(255,255,255,0.22)';
    for (let tx = -11; tx <= 11; tx += 5.5) {
      ctx.fillRect(tx, -12.6, 2.2, 3.6);
      ctx.fillRect(tx, 9.0, 2.2, 3.6);
    }

    // Main Armored Body
    ctx.fillStyle = t.color;
    ctx.strokeStyle = '#23293f';
    ctx.lineWidth = 2.2;
    roundedRectPath(ctx, -12, -8.5, 24, 17, 3.5);
    ctx.fill();
    ctx.stroke();

    // Barrel extending along +X to BARREL_LENGTH=25
    ctx.fillStyle = t.color;
    roundedRectPath(ctx, 2, -2.8, CONTEST_PROFILE.barrelLength - 2, 5.6, 2.0);
    ctx.fill();
    ctx.stroke();

    // Turret Ring
    ctx.fillStyle = t.color;
    ctx.beginPath();
    ctx.arc(-1, 0, 6.8, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Laika / Elite Laika distinctive cyber-eye indicator on turret
    if (t.isBoss) {
      const isElite = t.id === 'elite_laika' || t.id.startsWith('elite_');
      if (isElite) {
        ctx.strokeStyle = '#fbbf24';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(-5.5, -4.2);
        ctx.lineTo(-1.5, 0);
        ctx.lineTo(-5.5, 4.2);
        ctx.stroke();
        ctx.fillStyle = '#fbbf24';
        ctx.beginPath();
        ctx.arc(1.5, 0, 2.9, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(1.9, -0.4, 1.1, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillStyle = '#ff2a2a';
        ctx.beginPath();
        ctx.arc(1.2, 0, 2.3, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    ctx.restore();
  }

  private renderTankLabel(
    ctx: CanvasRenderingContext2D,
    t: Tank,
    mapWidth: number,
    mapHeight: number,
    isCrowded: boolean
  ): void {
    const activeBadgeType =
      t.heldWeapon ??
      (t.divineShieldRemaining > 0
        ? 'divineShield'
        : t.magnetRemaining > 0
        ? 'magnet'
        : t.camoRemaining > 0
        ? 'camouflage'
        : t.activeBuff);
    const hasBadge = activeBadgeType !== null;
    const flipBelow = t.y < (hasBadge ? 54 : 38);
    const badgeY = flipBelow ? t.y + 25 : t.y - 25;
    const labelY = flipBelow ? (hasBadge ? t.y + 41 : t.y + 25) : hasBadge ? t.y - 40 : t.y - 25;
    const clampedLabelY = Math.max(12, Math.min(mapHeight - 12, labelY));

    if (activeBadgeType) {
      drawWeaponBadgeCanvas(ctx, activeBadgeType, t.x, badgeY, 16, 0.96);
      if (t.heldWeapon && t.heldCharges > 1) {
        ctx.save();
        ctx.font = '800 9px system-ui, -apple-system, sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.lineWidth = 3;
        ctx.strokeStyle = 'rgba(242, 241, 236, 0.95)';
        ctx.strokeText(`×${t.heldCharges}`, t.x + 10, badgeY + 2);
        ctx.fillStyle = '#283044';
        ctx.fillText(`×${t.heldCharges}`, t.x + 10, badgeY + 2);
        ctx.restore();
      }
    }

    const isHero =
      Boolean(t.isHuman) ||
      (!t.id.startsWith('laika_ffa_') &&
        !t.id.startsWith('hunter_') &&
        !t.id.startsWith('elite_ffa_') &&
        !t.id.startsWith('elite_hunter_') &&
        (!t.isBoss || t.id === 'elite_laika'));
    const faction = t.team ? TEAM_FACTION_COLORS[t.team] : undefined;
    ctx.save();
    ctx.font = isCrowded
      ? isHero
        ? '800 11.5px system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif'
        : '700 9.5px system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif'
      : '700 12.5px system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const labelText = faction ? `[${faction.label}] ${t.shortName}` : t.shortName;
    const textW = ctx.measureText(labelText).width;
    const padX = (isCrowded && isHero) || faction ? 6 : 2;
    const halfW = textW * 0.5 + padX;
    const labelX = Math.max(halfW + 4, Math.min(mapWidth - halfW - 4, t.x));

    if (faction) {
      ctx.fillStyle = faction.stroke;
      roundedRectPath(ctx, labelX - halfW, clampedLabelY - 8.5, halfW * 2, 17, 8.5);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.fillText(labelText, labelX, clampedLabelY + 0.5);
    } else if (isCrowded && isHero) {
      ctx.fillStyle = t.color === '#ffffff' ? 'rgba(31, 35, 46, 0.92)' : t.color;
      roundedRectPath(ctx, labelX - halfW, clampedLabelY - 8.5, halfW * 2, 17, 8.5);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.fillText(labelText, labelX, clampedLabelY + 0.5);
    } else {
      ctx.lineWidth = isCrowded ? 3.2 : 4;
      ctx.strokeStyle = 'rgba(242, 241, 236, 0.92)';
      ctx.lineJoin = 'round';
      ctx.strokeText(labelText, labelX, clampedLabelY);
      ctx.fillStyle = '#1f232e';
      ctx.fillText(labelText, labelX, clampedLabelY);
    }
    ctx.restore();
  }

  private renderDebugOverlay(ctx: CanvasRenderingContext2D, sim: TankSimulation): void {
    const debugMap = sim.getDebugMap();
    for (const t of sim.getTanks()) {
      if (!t.alive) continue;
      const dbg = debugMap.get(t.id);
      if (!dbg) continue;

      const accent = t.isBoss ? '#e03131' : t.color === '#ffffff' ? '#495057' : t.color;
      ctx.save();

      if (dbg.pathPoints && dbg.pathPoints.length > 1) {
        ctx.strokeStyle = `${accent}66`;
        ctx.lineWidth = 2;
        ctx.setLineDash([5, 5]);
        ctx.beginPath();
        ctx.moveTo(t.x, t.y);
        for (const pt of dbg.pathPoints) ctx.lineTo(pt.x, pt.y);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      if (dbg.aimRays) {
        ctx.strokeStyle = `${accent}cc`;
        ctx.lineWidth = 1.8;
        ctx.setLineDash([4, 3]);
        for (const ray of dbg.aimRays) {
          if (ray.length < 2) continue;
          ctx.beginPath();
          ctx.moveTo(ray[0].x, ray[0].y);
          for (let i = 1; i < ray.length; i++) ctx.lineTo(ray[i].x, ray[i].y);
          ctx.stroke();
        }
        ctx.setLineDash([]);
      }

      if (dbg.evadeVector) {
        ctx.strokeStyle = '#0ca678';
        ctx.lineWidth = 2.6;
        ctx.beginPath();
        ctx.moveTo(dbg.evadeVector.from.x, dbg.evadeVector.from.y);
        ctx.lineTo(dbg.evadeVector.to.x, dbg.evadeVector.to.y);
        ctx.stroke();
      }

      if (dbg.targetPoint) {
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(dbg.targetPoint.x, dbg.targetPoint.y, 7, 0, Math.PI * 2);
        ctx.stroke();
      }

      if (dbg.mode) {
        ctx.font = '700 9.5px ui-monospace, monospace';
        ctx.textAlign = 'center';
        ctx.fillStyle = accent;
        ctx.fillText(dbg.mode, t.x, t.y + 24);
      }

      ctx.restore();
    }
  }
}
