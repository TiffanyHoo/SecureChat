// 发送消息飞行动画：幽灵气泡从输入框文本区飞到消息列表中的真实气泡位置
import { sendTransferMotion } from './motion';

export interface SendTransferOrigin {
  rect: DOMRect;
  color: string;
  fontSize: string;
  lineHeight: string;
}

type Rgb = [number, number, number];

function parseColor(value: string): Rgb {
  const text = value.trim();
  if (/^#[0-9a-f]{3,8}$/i.test(text)) {
    const hex = text.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      return [
        Number.parseInt(hex[0] + hex[0], 16),
        Number.parseInt(hex[1] + hex[1], 16),
        Number.parseInt(hex[2] + hex[2], 16),
      ];
    }
    return [
      Number.parseInt(hex.slice(0, 2), 16),
      Number.parseInt(hex.slice(2, 4), 16),
      Number.parseInt(hex.slice(4, 6), 16),
    ];
  }
  const parts = text.match(/[\d.]+/g);
  if (!parts || parts.length < 3) return [91, 140, 255];
  return [Number(parts[0]), Number(parts[1]), Number(parts[2])];
}

function lerp(from: number, to: number, progress: number) {
  return from + (to - from) * progress;
}

function lerpRgb(from: Rgb, to: Rgb, progress: number) {
  return `rgb(${Math.round(lerp(from[0], to[0], progress))}, ${Math.round(
    lerp(from[1], to[1], progress),
  )}, ${Math.round(lerp(from[2], to[2], progress))})`;
}

/** CSS cubic-bezier(x1, y1, x2, y2) 求值：二分逼近 x 对应的进度，再取 y */
function cubicBezier(x1: number, y1: number, x2: number, y2: number) {
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;
  const sampleX = (t: number) => ((ax * t + bx) * t + cx) * t;
  const sampleY = (t: number) => ((ay * t + by) * t + cy) * t;
  return (x: number) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let low = 0;
    let high = 1;
    let t = x;
    for (let i = 0; i < 20; i += 1) {
      t = (low + high) / 2;
      if (sampleX(t) < x) low = t;
      else high = t;
    }
    return sampleY(t);
  };
}

/**
 * 播放发送飞行：起点与输入框文本区重合，终点为真实气泡位置。
 * 结束后移除幽灵层并调用 onFinish（由调用方展示真实气泡）。
 * 返回取消函数（卸载或下一次飞行时清理）。
 */
export function playSendTransfer(
  origin: SendTransferOrigin,
  target: HTMLElement,
  text: string,
  onFinish: () => void,
): () => void {
  const motion = sendTransferMotion;
  const start = origin.rect;
  const end = target.getBoundingClientRect();
  const endStyle = getComputedStyle(target);
  // 正文排版（字号、行高、颜色）以内层文本容器为准，避免落地时行距跳变
  const contentEl = target.querySelector<HTMLElement>('[data-message-content]');
  const contentStyle = getComputedStyle(contentEl ?? target);
  const startLineHeight = Number.parseFloat(origin.lineHeight) || 20;
  const endLineHeight = Number.parseFloat(contentStyle.lineHeight) || startLineHeight;
  const accent = parseColor(getComputedStyle(document.documentElement).getPropertyValue('--sc-accent'));

  const startPadding = [6, 8, 6, 8];
  const endPadding = [
    Number.parseFloat(endStyle.paddingTop) || 8,
    Number.parseFloat(endStyle.paddingRight) || 12,
    Number.parseFloat(endStyle.paddingBottom) || 8,
    Number.parseFloat(endStyle.paddingLeft) || 12,
  ];
  const startRadius = [16, 16, 16, 16];
  const endRadius = [
    Number.parseFloat(endStyle.borderTopLeftRadius) || 16,
    Number.parseFloat(endStyle.borderTopRightRadius) || 16,
    Number.parseFloat(endStyle.borderBottomLeftRadius) || 16,
    Number.parseFloat(endStyle.borderBottomRightRadius) || 16,
  ];
  const startColor = parseColor(origin.color);
  const endColor: Rgb = [255, 255, 255];

  const ghost = document.createElement('div');
  ghost.setAttribute('aria-hidden', 'true');
  ghost.textContent = text;
  Object.assign(ghost.style, {
    position: 'fixed',
    zIndex: '100',
    pointerEvents: 'none',
    margin: '0',
    boxSizing: 'border-box',
    left: `${start.left}px`,
    top: `${start.top}px`,
    width: `${start.width}px`,
    height: `${start.height}px`,
    padding: `${startPadding[0]}px ${startPadding[1]}px ${startPadding[2]}px ${startPadding[3]}px`,
    borderRadius: '16px',
    backgroundColor: `rgba(${accent[0]}, ${accent[1]}, ${accent[2]}, 0)`,
    color: origin.color,
    fontSize: origin.fontSize,
    lineHeight: origin.lineHeight,
    fontFamily: getComputedStyle(document.body).fontFamily,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    overflowWrap: 'anywhere',
    overflow: 'hidden',
    boxShadow: '0 10px 30px rgba(0, 0, 0, 0.35)',
    transformOrigin: 'center',
    willChange: 'left, top, width, height, transform',
  });
  document.body.appendChild(ghost);

  const [bx1, by1, bx2, by2] = motion.bezier;
  const ease = cubicBezier(bx1, by1, bx2, by2);
  const startedAt = performance.now();
  let rafId = 0;
  let cancelled = false;

  const frame = (now: number) => {
    if (cancelled) return;
    const raw = Math.min(1, Math.max(0, (now - startedAt) / motion.durationMs));
    const progress = ease(raw);
    const arc = Math.sin(Math.PI * raw);

    ghost.style.left = `${lerp(start.left, end.left, progress)}px`;
    ghost.style.top = `${lerp(start.top, end.top, progress) - motion.arcY * arc}px`;
    ghost.style.width = `${lerp(start.width, end.width, progress)}px`;
    ghost.style.height = `${lerp(start.height, end.height, progress)}px`;
    ghost.style.paddingTop = `${lerp(startPadding[0], endPadding[0], progress)}px`;
    ghost.style.paddingRight = `${lerp(startPadding[1], endPadding[1], progress)}px`;
    ghost.style.paddingBottom = `${lerp(startPadding[2], endPadding[2], progress)}px`;
    ghost.style.paddingLeft = `${lerp(startPadding[3], endPadding[3], progress)}px`;
    ghost.style.borderTopLeftRadius = `${lerp(startRadius[0], endRadius[0], progress)}px`;
    ghost.style.borderTopRightRadius = `${lerp(startRadius[1], endRadius[1], progress)}px`;
    ghost.style.borderBottomLeftRadius = `${lerp(startRadius[2], endRadius[2], progress)}px`;
    ghost.style.borderBottomRightRadius = `${lerp(startRadius[3], endRadius[3], progress)}px`;
    ghost.style.backgroundColor = `rgba(${accent[0]}, ${accent[1]}, ${accent[2]}, ${progress})`;
    ghost.style.color = lerpRgb(startColor, endColor, progress);
    ghost.style.lineHeight = `${lerp(startLineHeight, endLineHeight, progress)}px`;
    ghost.style.boxShadow = `0 ${lerp(10, 0, progress)}px ${lerp(30, 0, progress)}px rgba(0, 0, 0, ${lerp(0.35, 0, progress)})`;

    const scale = lerp(motion.startScale, 1, progress);
    const tilt = motion.tilt * (1 - progress);
    ghost.style.transform = `scale(${scale}) rotate(${tilt}deg)`;

    if (raw < 1) {
      rafId = window.requestAnimationFrame(frame);
      return;
    }
    ghost.remove();
    onFinish();
  };

  rafId = window.requestAnimationFrame(frame);

  return () => {
    cancelled = true;
    window.cancelAnimationFrame(rafId);
    ghost.remove();
  };
}
