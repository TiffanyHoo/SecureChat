import type { ChatMessage } from '../store';

interface FileMessageProps {
  message: ChatMessage;
  mine: boolean;
  onSave: (uid: string, name: string) => void;
  onCancel: (uid: string) => void;
}

const formatSize = (bytes: number) => {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
};

/** 传输失败原因 → 用户可读文案 */
export const attachmentErrorText = (reason: string | undefined, file: boolean) => {
  const subject = file ? '文件' : '图片';
  switch (reason) {
    case 'too-large':
      return file ? `对方拒绝：${subject}超过大小限制` : `${subject}超过大小限制`;
    case 'busy':
      return `对方正在接收其他传输，请稍后重试`;
    case 'duplicate':
      return `${subject}标识重复`;
    case 'unsupported-type':
      return file
        ? `对方不支持该${subject}类型，可能版本过低`
        : `${subject}类型不受支持`;
    case 'cancelled':
      return `传输已取消`;
    case 'hash-mismatch':
      return `${subject}完整性校验失败，内容可能已损坏`;
    case 'timeout':
      return `${subject}传输超时`;
    case 'storage-unavailable':
      return `对方设备无法写入临时${subject}，或本次会话接收量已达上限`;
    case 'protocol':
      return `${subject}传输协议错误`;
    default:
      return reason ? `${subject}传输失败：${reason}` : `${subject}传输失败`;
  }
};

export function FileMessage({ message, mine, onSave, onCancel }: FileMessageProps) {
  const attachment = message.attachment;
  if (!attachment?.name) return null;
  const percent = Math.round(attachment.progress * 100);
  const failed = attachment.status === 'failed' || attachment.status === 'cancelled';
  const active = attachment.status === 'sending' || attachment.status === 'receiving';
  const ready = attachment.status === 'ready';
  const canSave = ready && !mine && Boolean(message.uid) && !attachment.savedPath;

  return (
    <div
      className={`relative w-fit max-w-[min(20rem,70vw)] overflow-hidden rounded-2xl border shadow-sm ${
        mine
          ? 'rounded-tr-sm border-accent/30 bg-accent-soft/40'
          : 'rounded-tl-sm border-line bg-surface'
      }`}
    >
      <div className="flex items-center gap-3 px-3 py-2.5">
        <div
          className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-surface-muted text-ink-muted"
          aria-hidden="true"
        >
          <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
            <path d="M14 3v5h5" />
          </svg>
        </div>
        <div className="min-w-0">
          <div className="truncate text-sm font-medium" title={attachment.name}>
            {attachment.name}
          </div>
          <div className="text-[0.7rem] text-ink-muted">
            {formatSize(attachment.size)} · {attachment.mime}
          </div>
        </div>
      </div>

      {active && (
        <div className="px-3 pb-2.5">
          <div className="h-1 overflow-hidden rounded-full bg-line">
            <div
              className="h-full rounded-full bg-accent transition-[width] duration-200"
              style={{ width: `${percent}%` }}
            />
          </div>
          <div className="mt-1 flex items-center justify-between text-[0.65rem] text-ink-muted">
            <span>
              {attachment.status === 'sending' ? '发送中' : '接收中'} · {percent}%
            </span>
            {attachment.status === 'sending' && message.uid && (
              <button
                type="button"
                onClick={() => onCancel(message.uid!)}
                className="cursor-pointer rounded-full border border-line px-2 py-0.5 hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
              >
                取消
              </button>
            )}
          </div>
        </div>
      )}

      {ready && !attachment.savedPath && (
        <div className="flex items-center justify-between gap-2 border-t border-line px-3 py-2 text-[0.72rem]">
          <span className="text-ink-muted">
            {mine ? '已发送 · 已加密传输' : '临时文件，断开后自动清理'}
          </span>
          {canSave && (
            <button
              type="button"
              onClick={() => onSave(message.uid!, attachment.name!)}
              disabled={attachment.saving}
              className="cursor-pointer rounded-full bg-accent px-2.5 py-1 text-white hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-60"
            >
              {attachment.saving ? '保存中…' : '保存'}
            </button>
          )}
        </div>
      )}

      {attachment.savedPath && (
        <div className="border-t border-line px-3 py-1.5 text-[0.7rem] text-ink-muted">
          已保存：<span className="select-text [overflow-wrap:anywhere]">{attachment.savedPath}</span>
        </div>
      )}

      {failed && (
        <div className="border-t border-line bg-surface px-2.5 py-1.5 text-[0.7rem] text-ink-muted">
          {attachmentErrorText(attachment.error, true)}
        </div>
      )}

      {!mine && ready && !attachment.savedPath && (
        <div className="px-3 pb-2 text-[0.62rem] text-ink-muted">
          文件未经病毒扫描，请确认来源可信后再打开。
        </div>
      )}
    </div>
  );
}
