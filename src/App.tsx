import { useEffect, useRef, useState, type FormEvent } from 'react';
import { motion } from 'motion/react';
import { ConnectionPanel, type ConnectionConfig } from './components/ConnectionPanel';
import { MessageList } from './components/MessageList';
import { NameSetup, loadDisplayName, saveDisplayName } from './components/NameSetup';
import { useSession } from './hooks/useSession';
import { buttonOver, buttonPrimary, buttonSecondary, buttonText } from './ui/ui';
import { breathPulse, springEnter, springPop, statusRipple } from './ui/motion';
import { formatCountdown, isConnected, isBusy, quoteSummary } from './store';

const MESSAGE_MAX_LINES = 3;

export default function App() {
  const [config, setConfig] = useState<ConnectionConfig>(() => ({
    mode: 'create',
    displayName: loadDisplayName(),
    roomCode: '',
  }));
  // 首次启动（未设置过名称）时显示设置引导（issue #7）
  const [needsNameSetup, setNeedsNameSetup] = useState(() => !loadDisplayName());
  const [input, setInput] = useState('');
  // 引用回复（issue #13）：仅保存被回复消息的 uid，展示内容从消息列表实时解析
  const [replyToUid, setReplyToUid] = useState<string | null>(null);
  const [copiedFlash, setCopiedFlash] = useState(false);
  const [now, setNow] = useState(Date.now());
  const {
    state: session,
    createRoom,
    joinRoom,
    disconnect,
    sendMessage,
    recallMessage,
    cancelRecallConfirm,
    sendImage,
    sendAttachment,
    saveFile,
    cancelImage,
    sendReaction,
    rekeyNow,
    requestOver,
    cancelOver,
    respondOver,
    copyRoomCode,
    noteTyping,
    setPrefs,
  } = useSession();

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const connected = isConnected(session);
  const busy = isBusy(session);
  const inChat = connected || busy;
  const sendingImage = session.messages.some((message) => message.attachment?.status === 'sending');
  const replyTarget =
    replyToUid === null ? undefined : session.messages.find((message) => message.uid === replyToUid);
  // 被回复的消息已不在列表中（如会话结束清空）时取消回复状态
  useEffect(() => {
    if (replyToUid !== null && !replyTarget) setReplyToUid(null);
  }, [replyToUid, replyTarget]);
  const messageInputRef = useRef<HTMLTextAreaElement>(null);
  const changeConfig = (field: keyof ConnectionConfig, value: string) => {
    setConfig((current) => ({ ...current, [field]: value }));
    // 面板中修改显示名时同步持久化，保证下次启动使用最新名称
    if (field === 'displayName' && value.trim()) saveDisplayName(value.trim());
  };

  const saveNameFromSetup = (name: string) => {
    setConfig((current) => ({ ...current, displayName: name }));
    setNeedsNameSetup(false);
  };

  const submitConnection = () => {
    if (config.mode === 'create') {
      void createRoom({
        displayName: config.displayName.trim(),
      });
    } else {
      void joinRoom({ roomCode: config.roomCode.trim(), displayName: config.displayName.trim() });
    }
  };

  const sendCurrentMessage = () => {
    if (!input.trim() || !connected) return;
    const content = input;
    const replyTo = replyTarget?.uid;
    setInput('');
    void sendMessage(config.displayName.trim(), content, replyTo).then((ok) => {
      if (ok) setReplyToUid(null);
    });
  };

  const submitMessage = (event: FormEvent) => {
    event.preventDefault();
    sendCurrentMessage();
  };

  // 输入框随内容增高，最多三条（issue #14）
  useEffect(() => {
    const element = messageInputRef.current;
    if (!element) return;
    element.style.height = 'auto';
    const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight) || 20;
    // 高度按 border-box 计算：py-2 上下各 8px，加上上下各 1px 边框
    const maxHeight = lineHeight * MESSAGE_MAX_LINES + 16 + 2;
    const targetHeight = Math.min(element.scrollHeight + 2, maxHeight);
    element.style.height = `${targetHeight}px`;
    element.style.overflowY = element.scrollHeight + 2 > maxHeight ? 'auto' : 'hidden';
  }, [input]);

  // 记录闪烁复位定时器：连点时清理上一次，避免早先的定时器提前关闭闪烁
  const copyFlashTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyFlashTimer.current), []);
  const handleCopyRoomCode = () => {
    void copyRoomCode();
    setCopiedFlash(true);
    window.clearTimeout(copyFlashTimer.current);
    copyFlashTimer.current = window.setTimeout(() => setCopiedFlash(false), 1600);
  };

  // 拖放到窗口的图片直接发送
  const handleImageFile = (file: File | undefined) => {
    if (!file || !connected || sendingImage) return;
    void sendImage(config.displayName.trim(), file);
  };

  useEffect(() => {
    if (!connected || sendingImage) return;
    // 拖放或粘贴的截图按图片直接发送
    const onPaste = (event: ClipboardEvent) => {
      const file = Array.from(event.clipboardData?.files ?? []).find((entry) =>
        entry.type.startsWith('image/'),
      );
      if (!file) return;
      event.preventDefault();
      void sendImage(config.displayName.trim(), file);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [connected, sendingImage, config.displayName, sendImage]);

  if (needsNameSetup) {
    return <NameSetup onSave={saveNameFromSetup} />;
  }

  if (!inChat) {
    return (
      <ConnectionPanel
        config={config}
        session={session}
        onChange={changeConfig}
        onSubmit={submitConnection}
        onDisconnect={() => void disconnect()}
      />
    );
  }

  const headerTitle = connected
    ? session.peerName || '对方'
    : config.mode === 'create'
      ? '等待对方加入…'
      : '正在连接…';

  return (
    <motion.main
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={springEnter}
      className="grid h-dvh w-full grid-rows-[auto_minmax(0,1fr)_auto_auto] bg-bg font-sans text-ink"
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault();
        handleImageFile(event.dataTransfer.files[0]);
      }}
    >
      <h1 className="sr-only">SChat</h1>
      <header className="z-10 flex items-center justify-between gap-3 border-b border-line bg-surface/90 px-4 py-2.5 backdrop-blur">
        <div className="flex min-w-0 items-center gap-2.5">
          <motion.span
            aria-hidden
            className={`relative inline-flex size-2.5 shrink-0 rounded-full ${
              connected
                ? 'bg-emerald-500 shadow-[0_0_0_3px_rgba(16,185,129,0.18)]'
                : 'bg-amber-400'
            }`}
            animate={connected ? undefined : { opacity: [1, 0.35, 1] }}
            transition={connected ? undefined : breathPulse}
          >
            {connected && (
              <motion.span
                className="absolute inset-0 rounded-full bg-emerald-500"
                initial={{ scale: 1, opacity: 0.45 }}
                animate={{ scale: 2.6, opacity: 0 }}
                transition={statusRipple}
              />
            )}
          </motion.span>
          <p className="m-0 truncate text-sm font-semibold leading-tight" aria-label="当前通话对象">
            {headerTitle}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {/* 房间码只在创建房间、等待对方加入时需要分享；连接中、已连接、OVER 协商和已断开后不再显示（issue #17） */}
          {session.generatedCode && session.connectionState === 'listening' && (
            <button type="button" className={buttonSecondary} onClick={handleCopyRoomCode}>
              <span className="sr-only">复制房间码</span>
              {/* grid 叠放两段文案，按钮宽度恒等于较宽者，交叉淡变时不产生布局跳动 */}
              <span className="grid">
                <motion.span
                  aria-hidden
                  className="col-start-1 row-start-1 inline-block"
                  animate={{ opacity: copiedFlash ? 1 : 0, y: copiedFlash ? 0 : 4 }}
                  transition={springPop}
                >
                  已复制 ✓
                </motion.span>
                <motion.span
                  aria-hidden
                  className="col-start-1 row-start-1 inline-block"
                  animate={{ opacity: copiedFlash ? 0 : 1, y: copiedFlash ? -4 : 0 }}
                  transition={springPop}
                >
                  复制房间码
                </motion.span>
              </span>
            </button>
          )}
          {connected && session.overPhase === 'idle' && !session.overEnding && (
            <button type="button" className={buttonOver} onClick={() => void requestOver()}>
              OVER
            </button>
          )}
          {session.overPhase === 'waiting' && !session.overEnding && (
            <div className="flex items-center gap-1.5 text-sm" role="status">
              <motion.span animate={{ opacity: [1, 0.35, 1] }} transition={breathPulse}>
                OVER 已发出…
              </motion.span>
              <button type="button" className={buttonText} onClick={() => void cancelOver()}>
                撤回
              </button>
            </div>
          )}
          {busy && (
            <button type="button" className={buttonSecondary} onClick={() => void disconnect()}>
              取消等待
            </button>
          )}
        </div>
      </header>

      <MessageList
        messages={session.messages}
        onRespondOver={(accept) => void respondOver(accept)}
        onToggleReaction={(uid, reaction) => void sendReaction(uid, reaction)}
        onRecall={(uid) => void recallMessage(uid)}
        canRecall={session.peerSupportsRecall || session.peerRecallUnknown}
        recallConfirmUid={session.recallConfirmUid}
        onRecallConfirm={() => void recallMessage(session.recallConfirmUid ?? '', true)}
        onRecallCancel={cancelRecallConfirm}
        onCancelImage={(uid) => void cancelImage(uid)}
        onSaveFile={(uid, name) => void saveFile(uid, name)}
        onReply={(uid) => {
          setReplyToUid(uid);
          messageInputRef.current?.focus();
        }}
      />

      <form
        className="flex flex-col gap-2 border-t border-line bg-surface px-3 py-2.5"
        onSubmit={submitMessage}
        aria-label="发送消息"
      >
        {replyTarget && (
          <div
            role="group"
            aria-label="正在回复"
            className="flex items-center gap-2 rounded-lg border border-line bg-surface-muted px-3 py-1.5 text-xs"
          >
            <div className="min-w-0 flex-1 border-l-2 border-accent pl-2">
              <strong className="block text-[0.7rem] font-semibold text-accent">
                正在回复 {replyTarget.sender ?? '对方'}
              </strong>
              <span className="line-clamp-1 block text-ink-muted">{quoteSummary(replyTarget)}</span>
            </div>
            <button
              type="button"
              className={buttonText}
              onClick={() => setReplyToUid(null)}
            >
              取消回复
            </button>
          </div>
        )}
        {/* 输入状态提示（issue #25）：固定高度占位，出现与消失时不引起布局跳动 */}
        <div className="flex min-h-5 items-center px-1 text-xs text-ink-muted" aria-live="polite">
          {connected && session.peerTyping && <span>对方正在输入…</span>}
        </div>
        <div className="flex gap-2">
        <button
          type="button"
          className={`${buttonSecondary} px-3`}
          onClick={() => void sendAttachment(config.displayName.trim())}
          disabled={!connected || sendingImage}
          aria-label="发送附件"
          title={sendingImage ? '传输中…' : '发送附件'}
        >
          <svg
            viewBox="0 0 24 24"
            aria-hidden="true"
            className="size-4"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M21.44 11.05 12.25 20.24a6 6 0 0 1-8.49-8.49l9.2-9.19a4 4 0 0 1 5.65 5.66l-9.2 9.19a2 2 0 0 1-2.82-2.83l8.49-8.48" />
          </svg>
        </button>
        <label htmlFor="message-input" className="sr-only">
          消息内容
        </label>
        <textarea
          ref={messageInputRef}
          id="message-input"
          name="message"
          rows={1}
          value={input}
          onChange={(event) => {
            setInput(event.target.value);
            noteTyping(event.target.value);
          }}
          onKeyDown={(event) => {
            // Esc 取消回复；回应面板打开时焦点在面板内，不会走到这里
            if (event.key === 'Escape' && replyToUid !== null) {
              event.preventDefault();
              setReplyToUid(null);
              return;
            }
            // Shift/Alt+Enter 换行；输入法组词中的回车不发送（issue #14）
            if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
              if (event.nativeEvent.isComposing) return;
              event.preventDefault();
              sendCurrentMessage();
            }
          }}
          placeholder="输入消息，回车发送，Shift+Enter 换行"
          enterKeyHint="send"
          autoComplete="off"
          disabled={!connected}
          className="chat-input min-w-0 flex-1 resize-none rounded-2xl border border-transparent bg-surface-muted px-4 py-2 text-sm leading-5 text-ink transition placeholder:text-ink-muted/70 focus-visible:border-accent focus-visible:bg-surface focus-visible:outline-none disabled:cursor-not-allowed"
        />
        <button type="submit" className={buttonPrimary} disabled={!connected || !input.trim()}>
          发送
        </button>
        </div>
      </form>

      <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-line bg-surface-muted px-4 py-2 text-xs text-ink-muted">
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {connected
            ? `加密纪元 ${session.epoch} · 密钥指纹 ${session.fingerprint} · ${formatCountdown(session.nextRotationUnixMs, now)} 后自动换钥`
            : '正在建立安全会话…'}
        </span>
        <button
          type="button"
          className="inline-flex cursor-pointer items-center justify-center whitespace-nowrap rounded-lg border border-line bg-surface px-3 py-1.5 text-xs font-medium text-ink shadow-sm transition hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:pointer-events-none disabled:opacity-50"
          disabled={!connected || session.rekeying}
          onClick={() => void rekeyNow()}
        >
          {session.rekeying ? '换钥中…' : '立即换钥'}
        </button>
        {/* 隐私偏好（issue #25）：消息状态与“正在输入”均可单独关闭 */}
        <details className="relative">
          <summary
            className={`${buttonSecondary} cursor-pointer list-none px-3`}
            title="设置"
            aria-label="设置"
          >
            设置
          </summary>
          <div className="absolute bottom-full right-0 z-10 mb-2 flex w-72 flex-col gap-2 rounded-xl border border-line bg-surface p-3 text-xs text-ink shadow-lg">
            <label className="flex cursor-pointer items-center justify-between gap-3">
              <span>显示消息状态（已送达 / 已读）</span>
              <input
                type="checkbox"
                checked={session.receiptsEnabled}
                onChange={(event) => setPrefs({ receiptsEnabled: event.target.checked })}
              />
            </label>
            <label className="flex cursor-pointer items-center justify-between gap-3">
              <span>向对方分享“正在输入”状态</span>
              <input
                type="checkbox"
                checked={session.typingEnabled}
                onChange={(event) => setPrefs({ typingEnabled: event.target.checked })}
              />
            </label>
          </div>
        </details>
      </footer>
    </motion.main>
  );
}
