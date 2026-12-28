import { useState } from 'react';
import type { LinkPreview } from '../store';

interface LinkCardProps {
  preview: LinkPreview;
  mine: boolean;
  onOpen: (url: string) => void;
}

/** 宽高比低于此值的预览图按方图处理：缩小为右侧缩略图，不占用大图区域 */
const COMPACT_MAX_RATIO = 1.3;

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

const frame = (mine: boolean) =>
  `block w-full min-w-[13rem] max-w-full cursor-pointer overflow-hidden rounded-2xl border text-left shadow-sm motion-safe:transition-[border-color,box-shadow] hover:border-accent hover:shadow-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${
    mine
      ? 'border-accent/30 bg-accent-soft/40'
      : 'border-line bg-surface'
  }`;

function Body({ preview }: { preview: LinkPreview }) {
  const host = hostOf(preview.url);
  return (
    <>
      <div className="text-[0.68rem] tracking-wide text-ink-muted uppercase">
        {preview.siteName ?? host}
      </div>
      <div className="line-clamp-2 text-sm leading-snug font-semibold text-ink">{preview.title}</div>
      {preview.description && (
        <div className="line-clamp-2 text-xs leading-relaxed text-ink-muted">
          {preview.description}
        </div>
      )}
      <div className="mt-1 flex items-center gap-1.5 text-xs text-ink-muted">
        <svg
          viewBox="0 0 24 24"
          aria-hidden="true"
          className="size-3 shrink-0 fill-none stroke-current stroke-[2]"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" />
          <path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" />
        </svg>
        <span className="truncate select-text">{host}</span>
        <svg
          viewBox="0 0 24 24"
          aria-hidden="true"
          className="ml-auto size-3 shrink-0 fill-none stroke-current stroke-[2] opacity-0 motion-safe:transition-opacity group-hover/card:opacity-80"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M7 17 17 7M8 7h9v9" />
        </svg>
      </div>
    </>
  );
}

/** 消息里的链接卡片；点击在系统浏览器中打开 */
export function LinkCard({ preview, mine, onOpen }: LinkCardProps) {
  if (preview.status === 'loading') {
    return (
      <div
        role="status"
        aria-label="正在解析链接"
        className={`${frame(mine)} pointer-events-none`}
      >
        <div className="aspect-[1.91/1] animate-pulse bg-surface-muted" />
        <div className="space-y-2 px-3 py-2.5">
          <div className="h-2.5 w-2/5 animate-pulse rounded bg-surface-muted" />
          <div className="h-3 w-11/12 animate-pulse rounded bg-surface-muted" />
          <div className="h-3 w-3/5 animate-pulse rounded bg-surface-muted" />
        </div>
      </div>
    );
  }

  const image = preview.image;
  // 页面声明了预览图且尚未失败（已下载或仍在下载）时才预留图片区域
  const showPicture = Boolean(image) || (Boolean(preview.imageUrl) && image === undefined);
  const [compact, setCompact] = useState(false);
  const className = `${frame(mine)} group/card ${compact ? 'flex items-stretch' : ''}`;

  const picture = image ? (
    <img
      src={image}
      alt=""
      onLoad={(event) => {
        const { naturalWidth, naturalHeight } = event.currentTarget;
        if (naturalHeight > 0 && naturalWidth / naturalHeight < COMPACT_MAX_RATIO) setCompact(true);
      }}
      className={compact ? 'size-full object-cover' : 'aspect-[1.91/1] w-full object-cover'}
    />
  ) : (
    <div
      className={`animate-pulse bg-surface-muted ${compact ? 'size-full' : 'aspect-[1.91/1] w-full'}`}
    />
  );

  return (
    <button
      type="button"
      onClick={() => onOpen(preview.url)}
      title={`在浏览器中打开：${preview.url}`}
      className={className}
    >
      {compact ? (
        <>
          <div className="min-w-0 flex-1 px-3 py-2.5">
            <Body preview={preview} />
          </div>
          {showPicture && (
            <div className="w-[6.5rem] shrink-0 border-l border-line/60">{picture}</div>
          )}
        </>
      ) : (
        <>
          {showPicture && picture}
          <div className="px-3 py-2.5">
            <Body preview={preview} />
          </div>
        </>
      )}
    </button>
  );
}
