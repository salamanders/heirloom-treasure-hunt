import type { BoundingBox2D } from '../types/treasure';
import { computePointerArrowEndpoints } from './frameAnalyzer';

export interface OverlayBox {
  box: BoundingBox2D;
  label: string;
  color: string;
  variant?: 'guide' | 'tagged' | 'detail';
  hideLabelPill?: boolean;
}

export function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/**
 * Draws a calm, Google-Maps-style pointer arrow strictly inside screen margins.
 * Zero audio or flashing.
 */
export function drawPointerArrow(
  ctx: CanvasRenderingContext2D,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  color: string
): void {
  const dx = toX - fromX;
  const dy = toY - fromY;
  const len = Math.hypot(dx, dy);
  if (len < 24) return;

  const angle = Math.atan2(dy, dx);
  const endX = toX - Math.cos(angle) * 10;
  const endY = toY - Math.sin(angle) * 10;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.strokeStyle = '#FFFDF8';
  ctx.lineWidth = 10;
  ctx.beginPath();
  ctx.moveTo(fromX, fromY);
  ctx.lineTo(endX, endY);
  ctx.stroke();

  ctx.strokeStyle = color;
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(fromX, fromY);
  ctx.lineTo(endX, endY);
  ctx.stroke();

  const headLen = 18;
  ctx.fillStyle = color;
  ctx.strokeStyle = '#FFFDF8';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(toX, toY);
  ctx.lineTo(
    toX - headLen * Math.cos(angle - Math.PI / 6),
    toY - headLen * Math.sin(angle - Math.PI / 6)
  );
  ctx.lineTo(
    toX - headLen * Math.cos(angle + Math.PI / 6),
    toY - headLen * Math.sin(angle + Math.PI / 6)
  );
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

export function drawOverlays(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  boxes: OverlayBox[],
  showArrowToPrimary: boolean
): void {
  if (boxes.length === 0) return;

  boxes.forEach((entry, idx) => {
    const [ymin, xmin, ymax, xmax] = entry.box;
    const x = (xmin / 1000) * width;
    const y = (ymin / 1000) * height;
    const w = ((xmax - xmin) / 1000) * width;
    const h = ((ymax - ymin) / 1000) * height;

    ctx.save();
    if (entry.variant === 'tagged') {
      // Steady, calm warm-green halo around focused/completed items (zero flashing or pulsing).
      ctx.strokeStyle = 'rgba(46, 158, 95, 0.38)';
      ctx.lineWidth = 20;
      drawRoundedRect(ctx, x, y, w, h, 16);
      ctx.stroke();
    }

    ctx.strokeStyle = '#FFFDF8';
    ctx.lineWidth = 8;
    drawRoundedRect(ctx, x, y, w, h, 14);
    ctx.stroke();

    ctx.strokeStyle = entry.color;
    ctx.lineWidth = 4;
    drawRoundedRect(ctx, x, y, w, h, 14);
    ctx.stroke();

    if (!entry.hideLabelPill && entry.label) {
      ctx.font = 'bold 20px "Atkinson Hyperlegible", system-ui, sans-serif';
      const maxPillWidth = Math.max(80, width - 40);
      const textWidth = Math.min(maxPillWidth, ctx.measureText(entry.label).width + 24);
      const pillX = Math.max(20, Math.min(width - textWidth - 20, x));
      const pillY = y >= 52 ? y - 42 : Math.min(height - 48, Math.max(16, y + h + 8));

      ctx.fillStyle = entry.variant === 'tagged' ? '#16442B' : '#231B15';
      drawRoundedRect(ctx, pillX, pillY, textWidth, 34, 8);
      ctx.fill();
      ctx.strokeStyle = '#FFFDF8';
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.fillStyle = '#FFFDF8';
      ctx.textBaseline = 'middle';
      ctx.fillText(entry.label, pillX + 12, pillY + 17, textWidth - 24);
    }
    ctx.restore();

    const shouldConsiderArrow =
      entry.variant === 'detail' || (showArrowToPrimary && idx === 0 && entry.variant !== 'tagged');
    if (shouldConsiderArrow) {
      const endpoints = computePointerArrowEndpoints(entry.box, width, height);
      if (endpoints) {
        drawPointerArrow(
          ctx,
          endpoints.fromX,
          endpoints.fromY,
          endpoints.toX,
          endpoints.toY,
          entry.color
        );
      }
    }
  });
}

export function paintOverlayToCanvas(
  canvas: HTMLCanvasElement | null,
  boxes: OverlayBox[],
  showArrow: boolean
): void {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const rect = canvas.getBoundingClientRect();
  const cssW = Math.round(rect.width) || 360;
  const cssH = Math.round(rect.height) || 480;
  const scale = 960 / Math.max(cssW, cssH, 1);
  const targetW = Math.max(240, Math.round(cssW * scale));
  const targetH = Math.max(240, Math.round(cssH * scale));

  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (boxes.length > 0) {
    drawOverlays(ctx, canvas.width, canvas.height, boxes, showArrow);
  }
}
