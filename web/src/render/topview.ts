// カメラ配置を上から見た図（spec 5.4.4）：被験者、カメラ（2台または主カメラ1台）、視線、交差角
import { crossingAngleDeg, layoutToPosition } from '../calib/layout';
import type { LayoutCamera } from '../params';
import { syncCanvasSize } from './view2d';

export interface TopViewData {
  /** 見本（設定）の配置。フリーのときはnull（見本のカメラを描かない）。subがnullなら主カメラだけ */
  planned: { main: LayoutCamera; sub: LayoutCamera | null } | null;
  /** 外部校正による実測の配置。subがnullなら主カメラだけ */
  measured?: { main: LayoutCamera; sub: LayoutCamera | null } | null;
}

export function drawTopView(canvas: HTMLCanvasElement, d: TopViewData): void {
  const { w, h } = syncCanvasSize(canvas);
  const ctx = canvas.getContext('2d')!;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  ctx.fillStyle = '#0b0f17';
  ctx.fillRect(0, 0, w, h);
  const maxD =
    Math.max(
      3,
      d.planned?.main.distanceM ?? 0,
      d.planned?.sub?.distanceM ?? 0,
      d.measured?.main.distanceM ?? 0,
      d.measured?.sub?.distanceM ?? 0,
    ) * 1.2;
  const s = Math.min(w, h) / 2 / maxD;
  const cx = w / 2;
  const cy = h / 2;
  // 世界のX→右、Y（被験者の前）→上
  const P = (x: number, y: number) => [cx + x * s, cy - y * s] as const;
  // 距離の目盛り
  ctx.strokeStyle = '#1f2937';
  ctx.lineWidth = 1;
  for (let r = 1; r <= maxD; r++) {
    ctx.beginPath();
    ctx.arc(cx, cy, r * s, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.fillStyle = '#6b7280';
  ctx.font = `${11 * dpr}px sans-serif`;
  ctx.fillText('1m', cx + s + 2, cy - 2);
  // 被験者（正面の向きを三角で）
  ctx.fillStyle = '#e5e7eb';
  ctx.beginPath();
  ctx.arc(cx, cy, 8 * dpr, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  const [fx, fy] = P(0, 0.45);
  ctx.moveTo(fx, fy);
  ctx.lineTo(cx - 6 * dpr, cy - 10 * dpr);
  ctx.lineTo(cx + 6 * dpr, cy - 10 * dpr);
  ctx.closePath();
  ctx.fill();
  ctx.fillText('正面', fx + 6 * dpr, fy);

  const drawCam = (c: LayoutCamera, color: string, label: string, dashed: boolean) => {
    const [x, y] = layoutToPosition(c);
    const [px, py] = P(x, y);
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 2 * dpr;
    ctx.setLineDash(dashed ? [6 * dpr, 4 * dpr] : []);
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(cx, cy);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.rect(px - 7 * dpr, py - 7 * dpr, 14 * dpr, 14 * dpr);
    if (dashed) ctx.stroke();
    else ctx.fill();
    ctx.fillText(label, px + 10 * dpr, py + 4 * dpr);
  };
  const pl = d.planned;
  if (pl) {
    drawCam(pl.main, '#3b82f6', `主 ${pl.main.azimuthDeg.toFixed(0)}°`, false);
    if (pl.sub) drawCam(pl.sub, '#f97316', `副 ${pl.sub.azimuthDeg.toFixed(0)}°`, false);
  }
  const me = d.measured;
  if (me) {
    // 見本がない（フリー）ときは、実測の位置だけを角度つきで描く
    drawCam(me.main, '#93c5fd', pl ? '主(実測)' : `主(実測) ${me.main.azimuthDeg.toFixed(0)}°`, true);
    if (me.sub)
      drawCam(me.sub, '#fdba74', pl ? '副(実測)' : `副(実測) ${me.sub.azimuthDeg.toFixed(0)}°`, true);
  }
  ctx.fillStyle = '#e5e7eb';
  ctx.font = `${13 * dpr}px sans-serif`;
  const lines: string[] = [];
  if (pl?.sub) lines.push(`交差角 ${crossingAngleDeg(pl.main, pl.sub).toFixed(0)}°`);
  if (me?.sub) lines.push(`実測 ${crossingAngleDeg(me.main, me.sub).toFixed(1)}°`);
  if (!pl) lines.push('フリー（見本なし）');
  lines.forEach((t, i) => ctx.fillText(t, 8 * dpr, (18 + 18 * i) * dpr));
}
