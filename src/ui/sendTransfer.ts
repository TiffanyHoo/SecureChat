// 发送消息飞行动画：幽灵气泡从输入框文本区飞到消息列表中的真实气泡位置。
// 飞行途中正文自左向右逐字翻滚并落定为密文，落地时与真实气泡的密文态完全一致
import { FLIP_INTERVAL_MS, cipherGlyphsFor, randGlyph } from '../components/CipherText';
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

/** 幽灵层中参与逐字加密的字符：原始字符占位 + 密文字符覆盖，结构与真实气泡的 CipherText 一致 */
interface GhostChar {
  span: HTMLSpanElement;
  glyph: HTMLSpanElement;
  ch: string;
  /** 落定时显示的密文字符，与真实气泡同源，保证交接不跳变 */
  lockedGlyph: string;
  /** 开始翻滚 / 落定的时刻，相对飞行开始（ms） */
  rollFrom: number;
  lockAt: number;
  state: 'plain' | 'rolling' | 'cipher';
  lastFlip: number;
}

/** 填充幽灵层正文，并按自左向右的波排定每个字符的翻滚与落定时刻 */
function fillGhostChars(ghost: HTMLElement, text: string): GhostChar[] {
  const chars: GhostChar[] = [];
  const glyphs = cipherGlyphsFor(text);
  let index = 0;
  for (const ch of text) {
    const lockedGlyph = glyphs[index];
    index += 1;
    if (ch === '\r') continue;
    if (/\s/.test(ch)) {
      ghost.appendChild(document.createTextNode(ch));
      continue;
    }
    const span = document.createElement('span');
    span.className = 'cipher-char';
    span.dataset.state = 'plain';
    const orig = document.createElement('span');
    orig.className = 'cipher-orig';
    orig.textContent = ch;
    const glyph = document.createElement('span');
    glyph.className = 'cipher-glyph';
    glyph.style.opacity = 'var(--ghost-glyph-opacity)';
    glyph.textContent = lockedGlyph;
    span.appendChild(orig);
    span.appendChild(glyph);
    ghost.appendChild(span);
    chars.push({ span, glyph, ch, lockedGlyph, rollFrom: 0, lockAt: 0, state: 'plain', lastFlip: 0 });
  }

  // 落定时刻在加密时间窗内均分；翻滚时长随文字长度自适应，与 CipherText 的波一致
  const from = sendTransferMotion.encryptFrom * sendTransferMotion.durationMs;
  const to = sendTransferMotion.encryptTo * sendTransferMotion.durationMs;
  const slot = (to - from) / Math.max(1, chars.length);
  const roll = Math.min(150, Math.max(50, slot * 3));
  chars.forEach((entry, i) => {
    entry.lockAt = from + slot * (i + 1);
    entry.rollFrom = Math.max(from, entry.lockAt - roll);
  });
  return chars;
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
  // 真实气泡中密文字符的不透明度：幽灵层已加密的字符随加密进度淡到同一数值，落地时亮度一致
  const sampleGlyph = target.querySelector<HTMLElement>('.cipher-glyph');
  const cipherOpacity = sampleGlyph
    ? Number.parseFloat(getComputedStyle(sampleGlyph).opacity) || 1
    : 1;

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
  // 幽灵层密文字符的不透明度逐帧写入该变量，一次写入作用于全部字符
  ghost.style.setProperty('--ghost-glyph-opacity', '1');
  const chars = fillGhostChars(ghost, text);
  document.body.appendChild(ghost);

  const [bx1, by1, bx2, by2] = motion.bezier;
  const ease = cubicBezier(bx1, by1, bx2, by2);
  const startedAt = performance.now();
  let rafId = 0;
  let cancelled = false;

  const frame = (now: number) => {
    if (cancelled) return;
    const elapsed = now - startedAt;
    const raw = Math.min(1, Math.max(0, elapsed / motion.durationMs));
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

    // 逐字加密：自左向右推进，轮到的字符先翻滚，到点后落定为密文
    for (const entry of chars) {
      if (entry.state === 'cipher' || elapsed < entry.rollFrom) continue;
      if (elapsed >= entry.lockAt) {
        entry.state = 'cipher';
        entry.span.dataset.state = 'cipher';
        entry.glyph.textContent = entry.lockedGlyph;
        continue;
      }
      entry.state = 'rolling';
      entry.span.dataset.state = 'rolling';
      if (now - entry.lastFlip >= FLIP_INTERVAL_MS) {
        entry.glyph.textContent = randGlyph(entry.ch);
        entry.lastFlip = now;
      }
    }
    // 已加密字符随加密进度淡到真实气泡的密文不透明度
    const encryptT = Math.min(
      1,
      Math.max(0, (raw - motion.encryptFrom) / (motion.encryptTo - motion.encryptFrom)),
    );
    ghost.style.setProperty('--ghost-glyph-opacity', String(lerp(1, cipherOpacity, encryptT)));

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
