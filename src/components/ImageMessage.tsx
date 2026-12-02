import type { ChatMessage } from '../store';

interface ImageMessageProps {
  message: ChatMessage;
  mine: boolean;
  onOpen: (url: string) => void;
  onCancel: (uid: string) => void;
  onLoad?: () => void;
}

const formatSize = (bytes: number) => {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
};

export function ImageMessage({ message, mine, onOpen, onCancel, onLoad }: ImageMessageProps) {
  const attachment = message.attachment;
  if (!attachment) return null;
  const percent = Math.round(attachment.progress * 100);
  const canOpen = Boolean(attachment.url);
  const failed = attachment.status === 'failed' || attachment.status === 'cancelled';
  const active = attachment.status === 'sending' || attachment.status === 'receiving';

  return (
    <div
      className={`relative w-fit max-w-[min(20rem,70vw)] overflow-hidden rounded-2xl border shadow-sm ${
        mine
          ? 'rounded-tr-sm border-accent/30 bg-accent-soft/40'
          : 'rounded-tl-sm border-line bg-surface'
      }`}
    >
      {canOpen ? (
        <button
          type="button"
          onClick={() => onOpen(attachment.url!)}
          className="block max-w-full cursor-zoom-in p-0 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
          aria-label="查看图片"
        >
          <img
            src={attachment.url}
            alt={`来自 ${message.sender ?? '对方'} 的图片`}
            onLoad={onLoad}
            className="block h-auto max-h-[50vh] max-w-full object-contain"
          />
        </button>
      ) : (
        <div
          className={`flex h-44 w-[min(18rem,60vw)] items-center justify-center ${
            failed ? 'bg-surface-muted text-ink-muted' : 'animate-pulse bg-surface-muted'
          }`}
          role="status"
          aria-label={failed ? '图片不可用' : '图片接收中'}
        >
          {failed ? '图片不可用' : '图片接收中…'}
        </div>
      )}

      {active && (
        <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/55 to-transparent px-2.5 pt-6 pb-2">
          <div className="h-1 overflow-hidden rounded-full bg-white/25">
            <div
              className="h-full rounded-full bg-white transition-[width] duration-200"
              style={{ width: `${percent}%` }}
            />
          </div>
          <div className="mt-1 flex items-center justify-between text-[0.65rem] text-white/90">
            <span>
              {attachment.status === 'sending' ? '发送中' : '接收中'} · {percent}%
            </span>
            <span>{formatSize(attachment.size)}</span>
          </div>
        </div>
      )}

      {attachment.status === 'sending' && message.uid && (
        <button
          type="button"
          onClick={() => onCancel(message.uid!)}
          className="absolute top-2 right-2 cursor-pointer rounded-full bg-black/55 px-2 py-1 text-[0.68rem] text-white backdrop-blur hover:bg-black/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        >
          取消
        </button>
      )}

      {failed && (
        <div className="border-t border-line bg-surface px-2.5 py-1.5 text-[0.7rem] text-ink-muted">
          {attachment.error ?? '图片传输失败'}
        </div>
      )}
    </div>
  );
}
