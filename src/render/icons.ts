import { WEAPONS } from '../engine/rules.ts';
import type { WeaponType } from '../engine/types.ts';

/**
 * 1:1 vector SVG of the Tank icon used across bottom HUD, right kill sidebar, lineup cards, and scoreboards.
 */
export function tankSvg(color: string, size = 64): string {
  return `
<svg width="${size}" height="${size}" viewBox="0 0 100 100" fill="none" xmlns="http://www.w3.org/2000/svg">
  <!-- Left & Right Treads -->
  <rect x="13" y="25" width="16" height="62" rx="7" fill="#23293f"/>
  <rect x="71" y="25" width="16" height="62" rx="7" fill="#23293f"/>
  <!-- Main Armored Hull -->
  <rect x="27" y="31" width="46" height="50" rx="11" fill="${color}" stroke="#23293f" stroke-width="5.5"/>
  <!-- Cannon Barrel -->
  <rect x="44" y="8" width="12" height="39" rx="4.5" fill="${color}" stroke="#23293f" stroke-width="5"/>
  <!-- Turret Ring -->
  <circle cx="50" cy="56" r="14.5" fill="${color}" stroke="#23293f" stroke-width="5.5"/>
</svg>`.trim();
}

/**
 * 1:1 vector SVG of Laika the Cyber-Hound Boss (black hound, glowing red eye, robotic chest zipper, chrome paw).
 */
export function laikaSvg(size = 64): string {
  return `
<svg width="${size}" height="${size}" viewBox="0 0 100 100" fill="none" xmlns="http://www.w3.org/2000/svg">
  <!-- Ears -->
  <path d="M31 28 L27 10 L42 20 Z" fill="#2f333d" stroke="#181a21" stroke-width="3" stroke-linejoin="round"/>
  <path d="M51 22 L57 8 L63 24 Z" fill="#3a3f4b" stroke="#181a21" stroke-width="3" stroke-linejoin="round"/>
  <!-- Tail -->
  <path d="M27 65 C15 62 14 72 22 77" stroke="#2f333d" stroke-width="7" stroke-linecap="round"/>
  <path d="M27 65 C15 62 14 72 22 77" stroke="#181a21" stroke-width="2.5" stroke-linecap="round"/>
  <!-- Body -->
  <path d="M27 52 C24 68 28 84 36 86 L66 86 C71 84 72 68 67 52 L60 44 L36 44 Z" fill="#3a3f4b" stroke="#181a21" stroke-width="3.2" stroke-linejoin="round"/>
  <!-- Robotic Chest Zipper & Internals -->
  <path d="M40 44 L56 44 L51 67 L45 67 Z" fill="#181b22" stroke="#181a21" stroke-width="2"/>
  <path d="M45 45 L46 64" stroke="#e03131" stroke-width="2.6" stroke-linecap="round"/>
  <path d="M51 45 L49 64" stroke="#2f7cf6" stroke-width="2.4" stroke-linecap="round"/>
  <path d="M48 47 L48 63" stroke="#d9dde6" stroke-width="2.2" stroke-linecap="round"/>
  <!-- Bolts on belly -->
  <circle cx="42" cy="73" r="3" fill="#596070" stroke="#181a21" stroke-width="1.6"/>
  <circle cx="56" cy="73" r="3" fill="#596070" stroke="#181a21" stroke-width="1.6"/>
  <!-- Chrome Prosthetic Front Leg -->
  <rect x="36" y="77" width="8" height="15" rx="2" fill="#d0d5df" stroke="#181a21" stroke-width="2.2"/>
  <path d="M33 90 L47 90 L43 96 L37 96 Z" fill="#9ea6b5" stroke="#181a21" stroke-width="2"/>
  <!-- Back Paw -->
  <rect x="61" y="75" width="9" height="16" rx="4" fill="#2f333d" stroke="#181a21" stroke-width="2.4"/>
  <!-- Head & Snout -->
  <path d="M30 28 C30 19 42 16 55 20 L74 28 C78 30 79 37 74 42 C68 47 56 48 45 46 C34 44 29 37 30 28 Z" fill="#3e4350" stroke="#181a21" stroke-width="3.2" stroke-linejoin="round"/>
  <!-- Nose -->
  <ellipse cx="75" cy="31" rx="4.2" ry="3.2" fill="#14161c"/>
  <!-- Glowing Crimson Cyber Eye -->
  <path d="M48 27 L58 29 L53 34 Z" fill="#14161c"/>
  <circle cx="53.5" cy="30.2" r="2.6" fill="#ff2a2a"/>
  <circle cx="54.2" cy="29.6" r="1" fill="#ffb3b3"/>
</svg>`.trim();
}

/**
 * Vector SVG of Elite Laika — Crimson-Obsidian Apex Cyber-Hound Boss with gold reactor crest & dual blazing eyes.
 */
export function eliteLaikaSvg(size = 64): string {
  return `
<svg width="${size}" height="${size}" viewBox="0 0 100 100" fill="none" xmlns="http://www.w3.org/2000/svg">
  <!-- Blazing Crown / Cyber Ears -->
  <path d="M29 29 L22 7 L42 19 Z" fill="#7f1d1d" stroke="#141115" stroke-width="3" stroke-linejoin="round"/>
  <path d="M50 21 L59 5 L65 24 Z" fill="#b91c1c" stroke="#141115" stroke-width="3" stroke-linejoin="round"/>
  <path d="M42 18 L47 8 L52 19 Z" fill="#f59e0b" stroke="#141115" stroke-width="2.4" stroke-linejoin="round"/>
  <!-- Armored Tail -->
  <path d="M27 65 C13 61 12 73 22 78" stroke="#991b1b" stroke-width="7.5" stroke-linecap="round"/>
  <path d="M27 65 C13 61 12 73 22 78" stroke="#fbbf24" stroke-width="2.2" stroke-linecap="round"/>
  <!-- Crimson-Obsidian Body -->
  <path d="M26 52 C23 68 27 84 36 86 L67 86 C72 84 73 68 68 52 L61 43 L35 43 Z" fill="#23181c" stroke="#120f12" stroke-width="3.2" stroke-linejoin="round"/>
  <path d="M28 55 L36 45 L60 45 L67 55 L63 72 L32 72 Z" fill="#991b1b" stroke="#120f12" stroke-width="2.2"/>
  <!-- Golden Apex Reactor Core -->
  <polygon points="48,46 56,56 48,68 40,56" fill="#181216" stroke="#f59e0b" stroke-width="2.4"/>
  <circle cx="48" cy="57" r="4.2" fill="#fbbf24"/>
  <circle cx="48" cy="57" r="1.8" fill="#fffbeb"/>
  <!-- Gold-Trimmed Cyber Front Leg -->
  <rect x="36" y="76" width="8.5" height="16" rx="2" fill="#f59e0b" stroke="#120f12" stroke-width="2.2"/>
  <path d="M32 90 L48 90 L44 96 L36 96 Z" fill="#dc2626" stroke="#120f12" stroke-width="2"/>
  <!-- Back Paw -->
  <rect x="61" y="75" width="9.5" height="16" rx="4" fill="#7f1d1d" stroke="#120f12" stroke-width="2.4"/>
  <!-- Armored Wolf Head & Snout -->
  <path d="M29 28 C29 18 42 15 56 19 L76 28 C80 30 81 37 75 43 C69 48 56 49 44 46 C33 44 28 37 29 28 Z" fill="#b91c1c" stroke="#120f12" stroke-width="3.2" stroke-linejoin="round"/>
  <path d="M33 27 L53 22 L66 28 L52 33 Z" fill="#23181c"/>
  <!-- Nose -->
  <ellipse cx="76" cy="31" rx="4.4" ry="3.3" fill="#fbbf24" stroke="#120f12" stroke-width="1.5"/>
  <!-- Blazing Golden-Crimson Visor Eye -->
  <path d="M46 26 L61 29 L53 35 Z" fill="#120f12"/>
  <circle cx="54" cy="30" r="3.1" fill="#fbbf24"/>
  <circle cx="54.6" cy="29.4" r="1.3" fill="#ffffff"/>
</svg>`.trim();
}

/**
 * 1:1 vector SVG of each of the 11 Episode 6 power-up icons (used in the Power-ups guide and HUD).
 */
export function weaponIconSvg(type: WeaponType, size = 48): string {
  const color = WEAPONS[type].color;
  let inner = '';

  switch (type) {
    case 'shield':
      inner = `<path d="M32 16 L46 21 V33 C46 42 39.5 47.5 32 50 C24.5 47.5 18 42 18 33 V21 L32 16 Z" fill="${color}"/>`;
      break;
    case 'rapid':
      inner = `
        <path d="M21 20 L33 32 L21 44" stroke="${color}" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round"/>
        <path d="M34 20 L46 32 L34 44" stroke="${color}" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round"/>
      `;
      break;
    case 'triple':
      inner = `
        <path d="M45 20 L20 32 L45 44" stroke="${color}" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>
        <line x1="22" y1="32" x2="46" y2="32" stroke="${color}" stroke-width="5" stroke-linecap="round"/>
      `;
      break;
    case 'laser':
      inner = `
        <line x1="21" y1="43" x2="45" y2="19" stroke="${color}" stroke-width="5" stroke-linecap="round"/>
        <circle cx="21" cy="43" r="6.5" fill="${color}"/>
      `;
      break;
    case 'homing':
      inner = `<path d="M18 20 L48 32 L18 44 L25 32 Z" fill="${color}"/>`;
      break;
    case 'frag':
      inner = `
        <circle cx="32" cy="32" r="8" fill="${color}"/>
        <g stroke="${color}" stroke-width="4.2" stroke-linecap="round">
          <line x1="32" y1="14" x2="32" y2="20"/>
          <line x1="32" y1="44" x2="32" y2="50"/>
          <line x1="14" y1="32" x2="20" y2="32"/>
          <line x1="44" y1="32" x2="50" y2="32"/>
          <line x1="19" y1="19" x2="23.5" y2="23.5"/>
          <line x1="40.5" y1="40.5" x2="45" y2="45"/>
          <line x1="45" y1="19" x2="40.5" y2="23.5"/>
          <line x1="23.5" y1="40.5" x2="19" y2="45"/>
        </g>
      `;
      break;
    case 'mine':
      inner = `
        <g stroke="${color}" stroke-width="4.5" stroke-linecap="round">
          <line x1="32" y1="14" x2="32" y2="24"/>
          <line x1="19" y1="22" x2="26" y2="28"/>
          <line x1="45" y1="22" x2="38" y2="28"/>
        </g>
        <circle cx="32" cy="37" r="12.5" fill="${color}"/>
        <circle cx="32" cy="37" r="4.5" fill="#e53935"/>
      `;
      break;
    case 'divineShield':
      inner = `
        <path d="M32 14 L47 20 V33 C47 43 40 48.5 32 51 C24 48.5 17 43 17 33 V20 L32 14 Z" fill="${color}"/>
        <line x1="32" y1="23" x2="32" y2="41" stroke="#ffffff" stroke-width="4.8" stroke-linecap="round"/>
        <line x1="23" y1="32" x2="41" y2="32" stroke="#ffffff" stroke-width="4.8" stroke-linecap="round"/>
      `;
      break;
    case 'camouflage':
      inner = `
        <path d="M14 32 C20 22 26 19 32 19 C38 19 44 22 50 32 C44 42 38 45 32 45 C26 45 20 42 14 32 Z" stroke="${color}" stroke-width="4.5" fill="none" stroke-linejoin="round"/>
        <circle cx="32" cy="32" r="5.5" fill="${color}"/>
        <line x1="17" y1="47" x2="47" y2="17" stroke="${color}" stroke-width="4.8" stroke-linecap="round"/>
      `;
      break;
    case 'magnet':
      inner = `
        <path d="M21 19 V34 C21 41 25.5 46 32 46 C38.5 46 43 41 43 34 V19" stroke="${color}" stroke-width="7.5" fill="none" stroke-linecap="butt"/>
        <rect x="17.2" y="15" width="7.6" height="6.5" rx="1.5" fill="#9ca3af"/>
        <rect x="39.2" y="15" width="7.6" height="6.5" rx="1.5" fill="#9ca3af"/>
      `;
      break;
    case 'railgun':
      inner = `
        <line x1="33" y1="15" x2="33" y2="49" stroke="#93c5fd" stroke-width="5" stroke-linecap="round"/>
        <line x1="14" y1="32" x2="46" y2="32" stroke="${color}" stroke-width="6.5" stroke-linecap="round"/>
        <path d="M39 22 L50 32 L39 42" stroke="${color}" stroke-width="5.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
      `;
      break;
  }

  return `
<svg width="${size}" height="${size}" viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg">
  <rect x="4" y="4" width="56" height="56" rx="13" fill="#ffffff" stroke="${color}" stroke-width="4.5"/>
  ${inner}
</svg>`.trim();
}

/**
 * Draw any of the 11 power-up rounded-square badges directly on Canvas at (cx, cy) with side `size`.
 */
export function drawWeaponBadgeCanvas(
  ctx: CanvasRenderingContext2D,
  type: WeaponType,
  cx: number,
  cy: number,
  size: number,
  alpha = 1
): void {
  const color = WEAPONS[type].color;
  const half = size / 2;
  const r = size * 0.22;

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.translate(cx, cy);

  // Rounded white card with colored border
  roundedRectPath(ctx, -half, -half, size, size, r);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.lineWidth = Math.max(1.8, size * 0.085);
  ctx.strokeStyle = color;
  ctx.stroke();

  const s = size / 64;
  ctx.scale(s, s);
  ctx.translate(-32, -32);
  ctx.fillStyle = color;
  ctx.strokeStyle = color;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  switch (type) {
    case 'shield':
      ctx.beginPath();
      ctx.moveTo(32, 16);
      ctx.lineTo(46, 21);
      ctx.lineTo(46, 33);
      ctx.quadraticCurveTo(46, 44, 32, 50);
      ctx.quadraticCurveTo(18, 44, 18, 33);
      ctx.lineTo(18, 21);
      ctx.closePath();
      ctx.fill();
      break;

    case 'rapid':
      ctx.lineWidth = 5.5;
      ctx.beginPath();
      ctx.moveTo(20, 20);
      ctx.lineTo(32, 32);
      ctx.lineTo(20, 44);
      ctx.moveTo(33, 20);
      ctx.lineTo(45, 32);
      ctx.lineTo(33, 44);
      ctx.stroke();
      break;

    case 'triple':
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.moveTo(45, 20);
      ctx.lineTo(20, 32);
      ctx.lineTo(45, 44);
      ctx.moveTo(22, 32);
      ctx.lineTo(46, 32);
      ctx.stroke();
      break;

    case 'laser':
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.moveTo(21, 43);
      ctx.lineTo(45, 19);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(21, 43, 6.2, 0, Math.PI * 2);
      ctx.fill();
      break;

    case 'homing':
      ctx.beginPath();
      ctx.moveTo(18, 20);
      ctx.lineTo(48, 32);
      ctx.lineTo(18, 44);
      ctx.lineTo(25, 32);
      ctx.closePath();
      ctx.fill();
      break;

    case 'frag':
      ctx.beginPath();
      ctx.arc(32, 32, 8, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 4.2;
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        ctx.beginPath();
        ctx.moveTo(32 + Math.cos(a) * 12.5, 32 + Math.sin(a) * 12.5);
        ctx.lineTo(32 + Math.cos(a) * 18, 32 + Math.sin(a) * 18);
        ctx.stroke();
      }
      break;

    case 'mine':
      ctx.lineWidth = 4.5;
      ctx.beginPath();
      ctx.moveTo(32, 14);
      ctx.lineTo(32, 24);
      ctx.moveTo(19, 22);
      ctx.lineTo(26, 28);
      ctx.moveTo(45, 22);
      ctx.lineTo(38, 28);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(32, 37, 12.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#e53935';
      ctx.beginPath();
      ctx.arc(32, 37, 4.5, 0, Math.PI * 2);
      ctx.fill();
      break;

    case 'divineShield':
      ctx.beginPath();
      ctx.moveTo(32, 14);
      ctx.lineTo(47, 20);
      ctx.lineTo(47, 33);
      ctx.quadraticCurveTo(47, 45, 32, 51);
      ctx.quadraticCurveTo(17, 45, 17, 33);
      ctx.lineTo(17, 20);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 4.8;
      ctx.beginPath();
      ctx.moveTo(32, 23);
      ctx.lineTo(32, 41);
      ctx.moveTo(23, 32);
      ctx.lineTo(41, 32);
      ctx.stroke();
      break;

    case 'camouflage':
      ctx.lineWidth = 4.5;
      ctx.beginPath();
      ctx.moveTo(14, 32);
      ctx.quadraticCurveTo(32, 14, 50, 32);
      ctx.quadraticCurveTo(32, 50, 14, 32);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(32, 32, 5.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 4.8;
      ctx.beginPath();
      ctx.moveTo(17, 47);
      ctx.lineTo(47, 17);
      ctx.stroke();
      break;

    case 'magnet':
      ctx.lineWidth = 7.5;
      ctx.lineCap = 'butt';
      ctx.beginPath();
      ctx.moveTo(21, 19);
      ctx.lineTo(21, 34);
      ctx.arc(32, 34, 11, Math.PI, 0, true);
      ctx.lineTo(43, 19);
      ctx.stroke();
      ctx.fillStyle = '#9ca3af';
      ctx.fillRect(17.2, 15, 7.6, 6.2);
      ctx.fillRect(39.2, 15, 7.6, 6.2);
      break;

    case 'railgun':
      ctx.strokeStyle = '#93c5fd';
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.moveTo(33, 15);
      ctx.lineTo(33, 49);
      ctx.stroke();
      ctx.strokeStyle = color;
      ctx.lineWidth = 6.5;
      ctx.beginPath();
      ctx.moveTo(14, 32);
      ctx.lineTo(46, 32);
      ctx.stroke();
      ctx.lineWidth = 5.2;
      ctx.beginPath();
      ctx.moveTo(39, 22);
      ctx.lineTo(50, 32);
      ctx.lineTo(39, 42);
      ctx.stroke();
      break;
  }

  ctx.restore();
}

export function roundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}
