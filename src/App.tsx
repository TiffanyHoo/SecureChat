import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { flushSync } from 'react-dom';
import { motion } from 'motion/react';
import * as api from './api';
import { ConnectionPanel, type ConnectionConfig } from './components/ConnectionPanel';
import { MessageList } from './components/MessageList';
import { NameSetup, loadDisplayName, saveDisplayName } from './components/NameSetup';
import { useSession } from './hooks/useSession';
import { buttonSecondary, buttonText, headerButtonOver, headerButtonSecondary } from './ui/ui';
import {
  breathPulse,
  sendTransferMotion,
  springEnter,
  springPop,
  statusRipple,
} from './ui/motion';
import { playSendTransfer, type SendTransferOrigin } from './ui/sendTransfer';
import { isConnected, isBusy, quoteSummary } from './store';

const MESSAGE_MAX_LINES = 3;

interface PendingSendTransfer {
  text: string;
  knownIds: Set<string>;
  origin: SendTransferOrigin;
}

export default function App() {
  const [config, setConfig] = useState<ConnectionConfig>(() => ({
    mode: 'create',
    displayName: loadDisplayName(),
    roomCode: '',
  }));
  // 首次启动（未设置过名称）时显示设置引导（issue #7）
  const [needsNameSetup, setNeedsNameSetup] = useState(() => !loadDisplayName());
  const [input, setInput] = useState('');
  // 多行输入时切换为“正文占满上方、按钮沉底两侧”的布局
  const [multilineInput, setMultilineInput] = useState(false);
  // 引用回复（issue #13）：仅保存被回复消息的 uid，展示内容从消息列表实时解析
  const [replyToUid, setReplyToUid] = useState<string | null>(null);
  const [copiedFlash, setCopiedFlash] = useState(false);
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
    openImagePreview,
    openLink,
    sendReaction,
    requestOver,
    cancelOver,
    respondOver,
    copyRoomCode,
    markReading,
    stopReading,
    noteTyping,
    setPrefs,
  } = useSession();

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
  // 发送飞行动画：记录发送瞬间输入框位置，等新消息渲染后飞向真实气泡
  const pendingTransferRef = useRef<PendingSendTransfer | null>(null);
  const activeTransferIdRef = useRef<string | null>(null);
  const cancelTransferRef = useRef<(() => void) | null>(null);
  const [, setTransferVersion] = useState(0);
  const pendingTransfer = pendingTransferRef.current;
  const transferringMessage = pendingTransfer
    ? [...session.messages]
        .reverse()
        .find(
          (message) =>
            message.kind === 'mine' &&
            !pendingTransfer.knownIds.has(message.id) &&
            message.content === pendingTransfer.text,
        )
    : undefined;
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

  // 升级重启后自动回到升级前的房间（issue #47）：创建方按原房间码重新监听，加入方重新加入。
  // 恢复上下文在 Rust 侧取出即删除，这里再加一道保证只处理一次
  const restoreHandled = useRef(false);
  useEffect(() => {
    if (restoreHandled.current) return;
    restoreHandled.current = true;
    let disposed = false;
    void api
      .takeSessionRestore()
      .then((plan) => {
        if (disposed || !plan) return;
        // 面板同步回填角色、显示名与房间码，恢复失败时用户可以直接重试
        setConfig((current) => ({
          ...current,
          mode: plan.role === 'host' ? 'create' : 'join',
          displayName: plan.displayName,
          roomCode: plan.roomCode,
        }));
        if (plan.role === 'host') {
          void createRoom(
            { displayName: plan.displayName, restoreRoomCode: plan.roomCode },
            { restoring: true },
          );
        } else {
          void joinRoom(
            { roomCode: plan.roomCode, displayName: plan.displayName },
            { restoring: true },
          );
        }
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
    };
  }, [createRoom, joinRoom]);

  const sendCurrentMessage = () => {
    if (!input.trim() || !connected) return;
    const content = input;
    const replyTo = replyTarget?.uid;
    const originEl = messageInputRef.current;
    if (originEl) {
      const originStyle = getComputedStyle(originEl);
      pendingTransferRef.current = {
        text: content.trim(),
        knownIds: new Set(session.messages.map((message) => message.id)),
        origin: {
          rect: originEl.getBoundingClientRect(),
          color: originStyle.color,
          fontSize: originStyle.fontSize,
          lineHeight: originStyle.lineHeight,
        },
      };
    }
    setInput('');
    void sendMessage(config.displayName.trim(), content, replyTo).then((ok) => {
      if (ok) setReplyToUid(null);
    });
  };

  const submitMessage = (event: FormEvent) => {
    event.preventDefault();
    sendCurrentMessage();
  };

  // 输入框随内容增高，最多三条（issue #14）；多行时切换布局并平滑过渡高度
  useLayoutEffect(() => {
    const element = messageInputRef.current;
    if (!element) return;
    const style = getComputedStyle(element);
    const lineHeight = Number.parseFloat(style.lineHeight) || 20;

    // 是否多行：按单行布局下的可用文字宽度测量所需行数（而不是当前布局宽度，避免来回抖动）
    let nextMultiline = input.includes('\n');
    const container = element.parentElement;
    const narrowContentWidth = container ? container.clientWidth - 96 : 0;
    if (!nextMultiline && input && narrowContentWidth > 0) {
      const mirror = document.createElement('div');
      mirror.setAttribute('aria-hidden', 'true');
      Object.assign(mirror.style, {
        position: 'absolute',
        left: '-9999px',
        top: '0',
        visibility: 'hidden',
        pointerEvents: 'none',
        margin: '0',
        padding: '0',
        border: '0',
        boxSizing: 'content-box',
        width: `${narrowContentWidth}px`,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        overflowWrap: 'anywhere',
        fontSize: style.fontSize,
        fontFamily: style.fontFamily,
        fontWeight: style.fontWeight,
        fontStyle: style.fontStyle,
        letterSpacing: style.letterSpacing,
        lineHeight: style.lineHeight,
      });
      mirror.textContent = input;
      document.body.appendChild(mirror);
      nextMultiline = mirror.getBoundingClientRect().height > lineHeight * 1.5;
      mirror.remove();
    }
    setMultilineInput((previous) => (previous === nextMultiline ? previous : nextMultiline));

    element.style.height = 'auto';
    // 高度按 border-box 计算：py-1.5 上下各 6px，输入框无边框
    const maxHeight = lineHeight * MESSAGE_MAX_LINES + 12;
    const targetHeight = Math.min(element.scrollHeight, maxHeight);
    element.style.height = `${targetHeight}px`;
    element.style.overflowY = element.scrollHeight > maxHeight ? 'auto' : 'hidden';
  }, [input, multilineInput]);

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

  // 发送飞行动画：新消息渲染后从输入框飞向真实气泡，落位后展示真实气泡并回弹
  useEffect(() => {
    if (!transferringMessage) return;
    if (activeTransferIdRef.current === transferringMessage.id) return;
    const pending = pendingTransferRef.current;
    if (!pending) return;
    activeTransferIdRef.current = transferringMessage.id;
    const target = Array.from(document.querySelectorAll<HTMLElement>('[data-bubble-id]')).find(
      (element) => element.dataset.bubbleId === transferringMessage.id,
    );
    const finish = (sameFrame: boolean) => {
      activeTransferIdRef.current = null;
      cancelTransferRef.current = null;
      if (pendingTransferRef.current === pending) pendingTransferRef.current = null;
      const reveal = () => setTransferVersion((version) => version + 1);
      if (sameFrame) {
        // 同一帧内同步显示真实气泡并启动回弹：去掉幽灵层终态与真实气泡之间的空隙
        flushSync(reveal);
        if (typeof target?.animate === 'function') {
          target.animate(
            [
              { transform: 'scale(1)' },
              { transform: `scale(${sendTransferMotion.popScale})`, offset: 0.5 },
              { transform: 'scale(1)' },
            ],
            { duration: sendTransferMotion.popDurationMs, easing: 'ease-out' },
          );
        }
      } else {
        reveal();
      }
    };
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!target || reducedMotion || typeof window.requestAnimationFrame !== 'function') {
      finish(false);
      return;
    }
    const cancel = playSendTransfer(pending.origin, target, pending.text, () => finish(true));
    cancelTransferRef.current = cancel;
    return () => {
      if (cancelTransferRef.current === cancel) {
        cancelTransferRef.current = null;
        activeTransferIdRef.current = null;
        cancel();
      }
    };
  }, [transferringMessage]);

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
      <header className="z-10 flex items-center justify-between gap-3 border-b border-line bg-surface/90 px-4 py-2 backdrop-blur">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            aria-hidden
            className="relative inline-flex size-2.5 shrink-0 items-center justify-center"
          >
            {/* 对端窗口在前台时一圈水波由粗变细向外散开，停顿后重复；失焦或状态未知时不扩散 */}
            {connected && session.peerFocused === true && (
              <motion.span
                className="pointer-events-none absolute inset-0 rounded-full border-solid border-emerald-400 motion-reduce:hidden"
                initial={false}
                animate={{
                  scale: statusRipple.scale,
                  opacity: statusRipple.opacity,
                  borderWidth: statusRipple.borderWidth,
                }}
                transition={statusRipple.transition}
              />
            )}
            {/* 连接前琥珀色灯做呼吸动画；连接后 opacity 必须显式回到 1，
                否则会停留在呼吸被打断那一帧的随机值，两侧灯的亮度就会不一致 */}
            <motion.span
              className={`size-2.5 rounded-full motion-safe:transition-colors motion-safe:duration-300 ${
                !connected
                  ? 'bg-amber-400'
                  : session.peerFocused === false
                    ? 'bg-emerald-800 dark:bg-emerald-600'
                    : 'bg-emerald-500 shadow-[0_0_0_3px_rgba(16,185,129,0.18)]'
              }`}
              animate={!connected ? { opacity: [1, 0.35, 1] } : { scale: 1, opacity: 1 }}
              transition={!connected ? breathPulse : undefined}
            />
          </span>
          <p className="m-0 truncate text-sm font-semibold leading-tight" aria-label="当前通话对象">
            {headerTitle}
          </p>
          {/* 输入状态提示（issue #25）：显示在对方名字右侧，不占用消息区高度 */}
          {connected && session.peerTyping && (
            <span
              className="shrink-0 text-xs text-ink-muted"
              aria-live="polite"
            >
              输入中…
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {/* 隐私偏好（issue #25）：一个开关同时控制消息状态展示与“正在输入”分享；放在顶栏，向下展开 */}
          <details className="relative">
            <summary
              className={`${headerButtonSecondary} cursor-pointer list-none`}
              title="设置"
              aria-label="设置"
            >
              设置
            </summary>
            <div className="absolute top-full right-0 z-10 mt-2 flex w-72 flex-col gap-2 rounded-xl border border-line bg-surface p-3 text-xs text-ink shadow-lg">
              <label className="flex cursor-pointer items-center justify-between gap-3">
                <span>分享消息状态</span>
                <input
                  type="checkbox"
                  checked={session.receiptsEnabled}
                  onChange={(event) =>
                    setPrefs({ receiptsEnabled: event.target.checked, typingEnabled: event.target.checked })
                  }
                />
              </label>
            </div>
          </details>
          {/* 房间码只在创建房间、等待对方加入时需要分享；连接中、已连接、OVER 协商和已断开后不再显示（issue #17） */}
          {session.generatedCode && session.connectionState === 'listening' && (
            <button type="button" className={headerButtonSecondary} onClick={handleCopyRoomCode}>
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
            <button type="button" className={headerButtonOver} onClick={() => void requestOver()}>
              OVER
            </button>
          )}
          {busy && (
            <button type="button" className={headerButtonSecondary} onClick={() => void disconnect()}>
              取消等待
            </button>
          )}
        </div>
      </header>

      <MessageList
        messages={session.messages}
        hiddenMessageId={transferringMessage?.id ?? null}
        onRespondOver={(accept) => void respondOver(accept)}
        onToggleReaction={(uid, reaction) => void sendReaction(uid, reaction)}
        onReading={markReading}
        onReadingEnd={stopReading}
        onRecall={(uid) => void recallMessage(uid)}
        canRecall={session.peerSupportsRecall || session.peerRecallUnknown}
        showStatus={session.receiptsEnabled}
        recallConfirmUid={session.recallConfirmUid}
        onRecallConfirm={() => void recallMessage(session.recallConfirmUid ?? '', true)}
        onRecallCancel={cancelRecallConfirm}
        onCancelImage={(uid) => void cancelImage(uid)}
        onOpenImage={(url, uid) => void openImagePreview(url, uid)}
        onSaveFile={(uid, name) => void saveFile(uid, name)}
        onOpenLink={(url) => void openLink(url)}
        onReply={(uid) => {
          setReplyToUid(uid);
          messageInputRef.current?.focus();
        }}
      />

      {/* OVER 等待对方回应：样式与对方的 OVER 确认条一致，固定在输入栏上方闪烁提示 */}
      {session.overPhase === 'waiting' && !session.overEnding && (
        <section
          aria-label="OVER 等待对方回应"
          aria-live="polite"
          className="z-30 flex shrink-0 items-center justify-center gap-3 border-t border-over/40 bg-surface px-3 py-3 shadow-[0_-8px_24px_rgba(15,23,42,0.12)]"
        >
          <motion.span
            role="status"
            className="text-sm font-semibold text-over"
            animate={{ opacity: [1, 0.35, 1] }}
            transition={breathPulse}
          >
            OVER 已发出…
          </motion.span>
          <button type="button" className={buttonSecondary} onClick={() => void cancelOver()}>
            撤回
          </button>
        </section>
      )}

      <form
        className="flex flex-col gap-2 bg-bg px-3 py-2.5"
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
        <div className="flex flex-wrap items-end justify-between gap-1 rounded-[20px] bg-surface-muted p-1 ring-1 ring-line transition focus-within:bg-surface focus-within:ring-accent">
          <button
            type="button"
            className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-surface text-ink-muted ring-1 ring-line transition hover:bg-accent-soft hover:text-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:pointer-events-none disabled:opacity-50 active:scale-[0.96]"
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
              <path d="M12 5v14M5 12h14" />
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
            className={`chat-input min-h-8 min-w-0 resize-none bg-transparent px-2 py-1.5 text-sm leading-5 text-ink outline-none transition-[height] duration-200 ease-out placeholder:text-ink-muted/70 motion-reduce:transition-none disabled:cursor-not-allowed ${
              multilineInput ? 'order-first basis-full' : 'flex-1'
            }`}
          />
          <button
            type="submit"
            className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-gradient-to-b from-accent to-accent-strong text-white shadow-sm transition hover:from-accent-strong hover:to-accent-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:pointer-events-none disabled:opacity-40 active:scale-[0.96]"
            disabled={!connected || !input.trim()}
            aria-label="发送"
            title="发送"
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
              <path d="M12 19V5M5 12l7-7 7 7" />
            </svg>
          </button>
        </div>
      </form>
    </motion.main>
  );
}
