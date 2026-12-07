import { useCallback, useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { installUpdate, onUpdateStatus } from '../api';
import type { UpdateStatus } from '../types';
import { buttonPrimary, buttonSecondary } from '../ui/ui';
import { springEnter } from '../ui/motion';

/** 更新提示：启动静默检查发现新版本后弹窗，用户确认后才下载安装 */
export function UpdatePrompt() {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [installing, setInstalling] = useState(false);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;

    void onUpdateStatus((next) => {
      if (disposed) return;
      setStatus(next);
      if (next.kind === 'available' || next.kind === 'error') setInstalling(false);
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const dismiss = useCallback(() => setStatus(null), []);
  const confirm = useCallback(() => {
    setInstalling(true);
    void installUpdate().catch(() => setInstalling(false));
  }, []);

  useEffect(() => {
    if (!status) return;
    const busy = status.kind === 'downloading' || status.kind === 'installing';
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) dismiss();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [status, dismiss]);

  const items = status?.kind === 'available' ? noteItems(status.notes) : [];

  return (
    <AnimatePresence>
      {status && (
        <motion.div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
        >
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-labelledby="update-title"
            initial={{ opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97 }}
            transition={springEnter}
            className="w-full max-w-sm rounded-2xl border border-line bg-surface p-5 shadow-xl"
          >
            <h2 id="update-title" className="m-0 text-base font-semibold text-ink">
              {titleOf(status)}
            </h2>

            {status.kind === 'available' && items.length > 0 && (
              <ul className="mb-0 mt-2 max-h-40 list-none overflow-auto p-0 text-sm text-ink-muted">
                {items.map((item, index) => (
                  <li key={index} className="flex gap-2">
                    <span aria-hidden="true">•</span>
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            )}
            {status.kind === 'error' && (
              <p className="mb-0 mt-2 break-words text-sm text-ink-muted">
                {status.message ?? '未知错误'}
              </p>
            )}
            {status.kind === 'downloading' && (
              <div className="mt-3">
                <div className="h-2 w-full overflow-hidden rounded-full bg-surface-muted">
                  <div
                    className="h-full rounded-full bg-accent transition-[width] duration-300"
                    style={{ width: `${status.progress ?? 0}%` }}
                  />
                </div>
                <p className="mb-0 mt-2 text-xs text-ink-muted">{status.progress ?? 0}%</p>
              </div>
            )}

            <div className="mt-5 flex justify-end gap-2">
              {status.kind === 'available' && (
                <>
                  <button type="button" className={buttonSecondary} onClick={dismiss} disabled={installing}>
                    稍后
                  </button>
                  <button type="button" className={buttonPrimary} onClick={confirm} disabled={installing}>
                    {installing ? '准备中…' : '立即更新'}
                  </button>
                </>
              )}
              {(status.kind === 'none' || status.kind === 'error') && (
                <button type="button" className={buttonSecondary} onClick={dismiss}>
                  关闭
                </button>
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** 把更新说明按行拆成条目，去掉已有的列表符号 */
function noteItems(notes: string | null): string[] {
  if (!notes) return [];
  return notes
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*[-*•]\s*/, '').trim())
    .filter((line) => line.length > 0);
}

function titleOf(status: UpdateStatus): string {
  switch (status.kind) {
    case 'checking':
      return '正在检查更新…';
    case 'none':
      return '已是最新版本';
    case 'available':
      return status.version ? `发现新版本 v${status.version}` : '发现新版本';
    case 'downloading':
      return '正在下载更新…';
    case 'installing':
      return '正在安装，应用即将重启…';
    case 'error':
      return '更新失败';
  }
}
