import { useEffect, useImperativeHandle, useRef, type Ref } from 'react';

// 密文字符池，按原始字符宽度分档：
// ASCII 原字符 → 半角宽度的英/法字母与数字；CJK/全角原字符 → 全角宽度的符号与汉字
const POOL_ALNUM = (
  'ABCDEFGHIJKLMNOPQRSTUVWXYZ' +
  'abcdefghijklmnopqrstuvwxyz' +
  '0123456789' +
  'ÀÂÄÉÈÊËÎÏÔÖÙÛÜÇŒÆ' +
  'àâäéèêëîïôöùûüçœæ'
).split('');
const POOL_GEO = '◆◇◈■□▲△▼▽◉◎○●⊙◐◑◒◓▣▤▥▦▧▨▩※〆〇〓'.split('');
const POOL_KANA = (
  'アイウエオカキクケコサシスセソタチツテトナニヌネノ' +
  'ハヒフヘホマミムメモヤユヨラリルレロワヲン'
).split('');
const POOL_BOPOMOFO =
  'ㄅㄆㄇㄈㄉㄊㄋㄌㄍㄎㄏㄐㄑㄒㄓㄔㄕㄖㄗㄘㄙㄚㄛㄜㄝㄞㄟㄠㄡㄢㄣㄤㄥㄦㄧㄨㄩ'.split('');
const POOL_CIRCLED = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳'.split('');
const POOL_MISC = '☰☱☲☳☴☵☶☷♩♪♫♬★☆'.split('');
// 乱码汉字：单字常见但组合不成词，密文观感像乱写的中文
const POOL_HANZI = '垚烨晟焺琤瑀甦砚竑芃蕤聱訾赮辗邃鎏霁飙夆峋'.split('');

const POOL_WIDE = [
  ...POOL_GEO,
  ...POOL_KANA,
  ...POOL_BOPOMOFO,
  ...POOL_CIRCLED,
  ...POOL_MISC,
  ...POOL_HANZI,
];

// 匀速解码速度：ms/字，总时长随文本长度自适应
const DECODE_SPEED_MS_PER_CHAR = 20;
// 翻滚态密文字符的刷新间隔
export const FLIP_INTERVAL_MS = 45;

type CharState = 'plain' | 'cipher' | 'rolling';

interface CharEntry {
  // 空白字符（空格/换行等）不参与编解码，用文本节点表达
  span: HTMLSpanElement | null;
  // 密文字符层，绝对定位覆盖在原始字符上方；原始字符不参与编解码
  glyph: HTMLSpanElement | null;
  ch: string;
  state: CharState;
}

function pickGlyph(ch: string, random: number): string {
  const pool = ch.charCodeAt(0) < 128 ? POOL_ALNUM : POOL_WIDE;
  return pool[Math.floor(random * pool.length)];
}

/** 翻滚中的随机密文字符 */
export function randGlyph(ch: string): string {
  return pickGlyph(ch, Math.random());
}

// 同一段文字始终映射到同一组密文字符（FNV-1a 哈希作种子的 mulberry32）：
// 发送飞行的幽灵层与落地后的真实气泡据此共用同一组字符，交接时内容不跳变
export function cipherGlyphsFor(text: string): string[] {
  let seed = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    seed = Math.imul(seed ^ text.charCodeAt(i), 0x01000193);
  }
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return Array.from(text, (ch) => pickGlyph(ch, next()));
}

// 原始字符常驻 span 内占位，密文字符由内层 .cipher-glyph 绝对定位覆盖显示
// 因此明暗两态逐字符等宽，解码全程布局与气泡尺寸零变化
function lockChar(entry: CharEntry, toPlain: boolean) {
  const span = entry.span;
  if (!span) return;
  if (toPlain) {
    entry.state = 'plain';
    span.dataset.state = 'plain';
  } else {
    entry.state = 'cipher';
    span.dataset.state = 'cipher';
    if (entry.glyph) entry.glyph.textContent = randGlyph(entry.ch);
  }
}

// 统一的逐字波动画：解码左→右，回退右→左
// toPlain=true 解码：待处理字符按方向排成时间片，第 slot 个在 speed×(slot+1) 时刻落定为明文
// toPlain=false 回退：可读明文字符按右→左排时间片，等自己的时间片才开始翻滚后落定为密文；
// 已在翻滚中的字符直接收尾为密文
// 时间片以波前为 t=0 锚点：中途移出/重新进入时，第一个可见变化立即发生，
// 并从当前进度匀速继续，不会按全文绝对索引空等或空翻
function wave(
  chars: CharEntry[],
  speed: number,
  toPlain: boolean,
  isCancelled: () => boolean,
) {
  const target: CharState = toPlain ? 'plain' : 'cipher';
  const roll = Math.min(150, Math.max(50, speed * 3));
  const t0 = performance.now();
  const lastFlip = new Map<CharEntry, number>();

  // 待处理字符（排除不参与动画的空白字符）按动画方向排列：解码左→右，回退右→左
  const pendingChars = chars.filter((entry) => entry.span !== null && entry.state !== target);
  if (!toPlain) pendingChars.reverse();

  const plan = new Map<CharEntry, { start: number; lock: number }>();
  let slot = 0;
  pendingChars.forEach((entry) => {
    if (toPlain) {
      plan.set(entry, { start: 0, lock: speed * (slot + 1) });
      slot += 1;
    } else if (entry.state === 'rolling') {
      plan.set(entry, { start: 0, lock: roll });
    } else {
      const start = speed * slot;
      plan.set(entry, { start, lock: start + roll });
      slot += 1;
    }
  });

  function frame(now: number) {
    if (isCancelled()) return;
    const elapsed = now - t0;
    let hasPending = false;
    pendingChars.forEach((entry) => {
      if (entry.state === target) return;
      hasPending = true;
      const p = plan.get(entry);
      if (!p) return;
      if (elapsed < p.start) return; // 尚未轮到，保持原样
      const span = entry.span;
      if (!span) return;
      if (elapsed >= p.lock) {
        lockChar(entry, toPlain);
      } else {
        entry.state = 'rolling';
        span.dataset.state = 'rolling';
        const last = lastFlip.get(entry) ?? 0;
        if (now - last >= FLIP_INTERVAL_MS) {
          if (entry.glyph) entry.glyph.textContent = randGlyph(entry.ch);
          lastFlip.set(entry, now);
        }
      }
    });
    if (hasPending) requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

/**
 * 密文消息正文：默认逐字乱码，按 DECODE_SPEED_MS_PER_CHAR 匀速解码，
 * 回退时从右往左逐字回到密文；prefers-reduced-motion 时直接切换不播动画。
 * 解码/回退由外部通过 ref 调用（热区是外层消息气泡而非文本本身）。
 * 字符 span 在挂载时一次性构建，动画直接操作 DOM，不经过 React 重渲染。
 */
export interface CipherTextHandle {
  decode: () => void;
  revert: () => void;
}

export function CipherText({ text, ref }: { text: string; ref?: Ref<CipherTextHandle> }) {
  const containerRef = useRef<HTMLSpanElement>(null);
  const charsRef = useRef<CharEntry[]>([]);
  const tokenRef = useRef(0);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    container.textContent = '';
    const entries: CharEntry[] = [];
    const glyphs = cipherGlyphsFor(text);
    let index = 0;
    for (const ch of text) {
      const cipherGlyph = glyphs[index];
      index += 1;
      if (ch === '\r') continue;
      if (/\s/.test(ch)) {
        container.appendChild(document.createTextNode(ch));
        entries.push({ span: null, glyph: null, ch, state: 'plain' });
        continue;
      }
      const span = document.createElement('span');
      span.className = 'cipher-char';
      span.dataset.state = 'cipher';
      const orig = document.createElement('span');
      orig.className = 'cipher-orig';
      orig.textContent = ch; // 原始字符占位
      const glyph = document.createElement('span');
      glyph.className = 'cipher-glyph';
      glyph.textContent = cipherGlyph; // 密文字符（按文字确定性生成）
      span.appendChild(orig);
      span.appendChild(glyph);
      container.appendChild(span);
      entries.push({ span, glyph, ch, state: 'cipher' });
    }
    charsRef.current = entries;
    const token = ++tokenRef.current;
    return () => {
      tokenRef.current = token; // 卸载/重建后使进行中的动画失效
    };
  }, [text]);

  const startWave = (toPlain: boolean) => {
    const token = ++tokenRef.current;
    wave(
      charsRef.current,
      DECODE_SPEED_MS_PER_CHAR,
      toPlain,
      () => tokenRef.current !== token,
    );
  };

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const handleEnter = () => {
    if (reducedMotion) {
      charsRef.current.forEach((entry) => {
        if (entry.span && entry.state !== 'plain') lockChar(entry, true);
      });
      return;
    }
    startWave(true);
  };

  const handleLeave = () => {
    if (reducedMotion) {
      charsRef.current.forEach((entry) => {
        if (entry.span && entry.state !== 'cipher') lockChar(entry, false);
      });
      return;
    }
    startWave(false);
  };

  useImperativeHandle(ref, () => ({ decode: handleEnter, revert: handleLeave }));

  return <span ref={containerRef} aria-label={text} />;
}
