import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { sniffImageMime } from '../lib/image';
import './preview.css';

const MIN_ZOOM = 0.1;
const MAX_ZOOM = 16;
const WHEEL_SENSITIVITY = 0.0015;
const FIT_MARGIN = 0.92;

const root = document.getElementById('preview-root')!;
root.innerHTML = `
  <main id="stage" class="preview" aria-label="图片预览">
    <img id="image" class="preview__image" alt="图片预览" draggable="false" hidden />
    <p id="status" class="preview__status" role="status">正在加载图片…</p>
    <div class="preview__toolbar" role="toolbar" aria-label="图片操作">
      <button type="button" data-action="zoom-out" aria-label="缩小" title="缩小">−</button>
      <span id="scale-label" class="preview__scale">100%</span>
      <button type="button" data-action="zoom-in" aria-label="放大" title="放大">+</button>
      <button type="button" data-action="fit" aria-label="适应窗口" title="适应窗口">适应</button>
      <button type="button" data-action="close" aria-label="关闭图片预览" title="关闭">×</button>
    </div>
  </main>
`;

const stage = document.getElementById('stage')!;
const image = document.getElementById('image') as HTMLImageElement;
const status = document.getElementById('status')!;
const scaleLabel = document.getElementById('scale-label')!;
const toolbar = root.querySelector('.preview__toolbar')!;

let fitScale = 1;
let scale = 1;
let offsetX = 0;
let offsetY = 0;
let objectUrl: string | null = null;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

const applyTransform = () => {
  image.style.transform = `translate(${offsetX}px, ${offsetY}px) scale(${scale})`;
  scaleLabel.textContent = `${Math.round((scale / fitScale) * 100)}%`;
};

const fitToWindow = () => {
  if (!image.naturalWidth || !image.naturalHeight) return;
  const availableWidth = Math.max(1, stage.clientWidth * FIT_MARGIN);
  const availableHeight = Math.max(1, stage.clientHeight * FIT_MARGIN);
  fitScale = Math.min(availableWidth / image.naturalWidth, availableHeight / image.naturalHeight, 1);
  scale = fitScale;
  offsetX = 0;
  offsetY = 0;
  applyTransform();
};

/** 以指针位置为锚点缩放，避免滚轮缩放时图片从光标下方滑走 */
const zoomAt = (clientX: number, clientY: number, factor: number) => {
  const next = clamp(scale * factor, fitScale * MIN_ZOOM, fitScale * MAX_ZOOM);
  if (next === scale) return;
  const rect = stage.getBoundingClientRect();
  const pointerX = clientX - (rect.left + rect.width / 2);
  const pointerY = clientY - (rect.top + rect.height / 2);
  const ratio = next / scale;
  offsetX = pointerX - ratio * (pointerX - offsetX);
  offsetY = pointerY - ratio * (pointerY - offsetY);
  scale = next;
  applyTransform();
};

const zoomAtCenter = (factor: number) => {
  const rect = stage.getBoundingClientRect();
  zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, factor);
};

const closePreview = async () => {
  await invoke('close_image_preview').catch(() => undefined);
};

const load = async () => {
  status.hidden = false;
  status.textContent = '正在加载图片…';
  try {
    const bytes = await invoke<ArrayBuffer>('get_preview_image');
    const mime = sniffImageMime(new Uint8Array(bytes)) || 'application/octet-stream';
    const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
    image.onload = () => {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = url;
      image.hidden = false;
      status.hidden = true;
      fitToWindow();
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      status.textContent = '图片加载失败';
    };
    image.src = url;
  } catch (error) {
    status.textContent = `图片加载失败：${error instanceof Error ? error.message : String(error)}`;
  }
};

stage.addEventListener(
  'wheel',
  (event) => {
    if (image.hidden) return;
    event.preventDefault();
    zoomAt(event.clientX, event.clientY, Math.exp(-event.deltaY * WHEEL_SENSITIVITY));
  },
  { passive: false },
);

let dragging = false;
let dragStartX = 0;
let dragStartY = 0;
let dragOriginX = 0;
let dragOriginY = 0;

image.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  dragging = true;
  dragStartX = event.clientX;
  dragStartY = event.clientY;
  dragOriginX = offsetX;
  dragOriginY = offsetY;
  image.setPointerCapture(event.pointerId);
  stage.classList.add('preview--dragging');
});

image.addEventListener('pointermove', (event) => {
  if (!dragging) return;
  offsetX = dragOriginX + (event.clientX - dragStartX);
  offsetY = dragOriginY + (event.clientY - dragStartY);
  applyTransform();
});

const endDrag = (event: PointerEvent) => {
  if (!dragging) return;
  dragging = false;
  stage.classList.remove('preview--dragging');
  if (image.hasPointerCapture(event.pointerId)) image.releasePointerCapture(event.pointerId);
};

image.addEventListener('pointerup', endDrag);
image.addEventListener('pointercancel', endDrag);
image.addEventListener('dblclick', fitToWindow);

toolbar.addEventListener('click', (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-action]');
  if (!button) return;
  switch (button.dataset.action) {
    case 'zoom-in':
      zoomAtCenter(1.2);
      break;
    case 'zoom-out':
      zoomAtCenter(1 / 1.2);
      break;
    case 'fit':
      fitToWindow();
      break;
    case 'close':
      void closePreview();
      break;
    default:
      break;
  }
});

// 预览窗口同样屏蔽 WebView 自带的右键菜单（另存为 / 复制图片 / 共享等）
window.addEventListener('contextmenu', (event) => event.preventDefault());

window.addEventListener('keydown', (event) => {
  switch (event.key) {
    case 'Escape':
      event.preventDefault();
      void closePreview();
      break;
    case '+':
    case '=':
      zoomAtCenter(1.2);
      break;
    case '-':
      zoomAtCenter(1 / 1.2);
      break;
    case '0':
      fitToWindow();
      break;
    default:
      break;
  }
});

// 窗口尺寸变化时，仅在用户未缩放/拖动的情况下重新适应
window.addEventListener('resize', () => {
  if (image.hidden) return;
  if (Math.abs(scale - fitScale) < 0.001 && offsetX === 0 && offsetY === 0) fitToWindow();
});

window.addEventListener('pagehide', () => {
  if (objectUrl) URL.revokeObjectURL(objectUrl);
});

void listen('preview-image-updated', () => {
  void load();
}).catch(() => undefined);

void load();
