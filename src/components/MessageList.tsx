import { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  autoUpdate,
  FloatingPortal,
  offset,
  useDismiss,
  useFloating,
  useInteractions,
} from '@floating-ui/react';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { buttonOver, buttonSecondary } from '../ui/ui';
import { emojiMaxScale, chipExit, emojiPulse, springEnter, springPop } from '../ui/motion';
import {
  FILE_RECALL_ENABLED,
  isFileAttachment,
  quoteSummary,
  type ChatMessage,
  type ReactionKey,
} from '../store';
import { CipherText, type CipherTextHandle } from './CipherText';
import { FileMessage } from './FileMessage';
import { ImageMessage } from './ImageMessage';
import { LinkCard } from './LinkCard';

interface MessageListProps {
  messages: ChatMessage[];
  /** 正在播发送飞行动画的消息 id：暂不展示并跳过入场动画，落地后由上层恢复 */
  hiddenMessageId?: string | null;
  onRespondOver: (accept: boolean) => void;
  onToggleReaction: (uid: string, reaction: ReactionKey) => void;
  /** 鼠标移到对端消息上时通知上层，用于回执“解读中 / 已读” */
  onReading?: (uid: string) => void;
  /** 鼠标移开对端消息时通知上层，用于判断是否看完并回执“已读” */
  onReadingEnd?: (uid: string) => void;
  onCancelImage?: (uid: string) => void;
  onReply?: (uid: string) => void;
  onRecall?: (uid: string) => void;
  /** 对端是否可撤回（已确认支持，或能力未知需确认后强制发送）；否则撤回入口置灰 */
  canRecall?: boolean;
  /** 是否展示本端消息的状态图标（“分享消息状态”开关） */
  showStatus?: boolean;
  /** 等待用户确认是否强制撤回的消息；非空时显示撤回确认条 */
  recallConfirmUid?: string | null;
  onRecallConfirm?: () => void;
  onRecallCancel?: () => void;
  onOpenImage?: (url: string, uid?: string) => void;
  /** 保存接收到的通用文件（issue #24） */
  onSaveFile?: (uid: string, name: string) => void;
  /** 点击链接卡片，在系统浏览器中打开 */
  onOpenLink?: (url: string) => void;
}

const REACTION_EMOJI: Record<ReactionKey, string> = {
  like: '👍',
  heart: '❤️',
  copythat: '📻',
};

const REACTION_ARIA: Record<ReactionKey, string> = {
  like: '回应：赞',
  heart: '回应：爱心',
  copythat: '回应：Copy that',
};

const REACTION_ORDER: ReactionKey[] = ['like', 'heart', 'copythat'];
const STAMP_DURATION_MS = 1400;
const HIGHLIGHT_DURATION_MS = 1400;
const GROUP_WINDOW_MS = 5 * 60 * 1000;
/** 本端消息状态的展示文案（issue #25），状态本身用对勾图标表示 */
const STATUS_LABEL: Record<NonNullable<ChatMessage['status']>, string> = {
  sending: '发送中…',
  sent: '已发送',
  delivered: '已送达',
  reading: '对方正在解读',
  read: '已读',
};

/** 单个对勾；`double` 时叠加第二个对勾，组成“✓✓” */
function CheckMarks({ double, className }: { double?: boolean; className?: string }) {
  return (
    <svg
      viewBox="0 0 20 12"
      aria-hidden
      className={`h-3 w-5 fill-none stroke-current stroke-[1.8] stroke-linecap-round stroke-linejoin-round ${className ?? ''}`}
    >
      <path d="M1 6.5 4.5 10 11 2" />
      {double && <path d="M8 6.5 11.5 10 18 2" />}
    </svg>
  );
}

/** 发送时钟图标 */
function SendingClock() {
  return (
    <svg viewBox="0 0 12 12" aria-hidden className="h-3 w-3 fill-none stroke-current stroke-[1.5]">
      <circle cx="6" cy="6" r="5" />
      <path d="M6 3.2V6l1.8 1.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/**
 * 消息状态图标（参考 WhatsApp）：
 * 发送中、已发送（对方尚未确认收到）为时钟，已送达（对方尚未查看）为单个白色勾，
 * 对方解读中为两个蓝色勾，已读为两个绿色勾。
 * onSurface：图标直接放在页面背景上（链接卡片下方）时使用，改用页面文字色。
 */
function MessageStatusIcon({
  status,
  onSurface = false,
}: {
  status: NonNullable<ChatMessage['status']>;
  onSurface?: boolean;
}) {
  const title = STATUS_LABEL[status];
  const idle = onSurface ? 'text-ink-muted' : undefined;
  const current = onSurface ? 'currentColor' : '#ffffff';
  switch (status) {
    case 'sending':
    case 'sent':
      return (
        <span title={title} aria-label={title} className={onSurface ? 'text-ink-muted' : 'text-white/60'}>
          <SendingClock />
        </span>
      );
    case 'delivered':
      return (
        <span title={title} aria-label={title} className={idle ?? 'text-white'}>
          <CheckMarks />
        </span>
      );
    case 'reading':
      return (
        <span title={title} aria-label={title} className={idle ?? 'text-sky-300'}>
          {/* 解读中：白色 → 蓝 → 紫 → 粉 → 黄循环渐变并呼吸闪烁，表示对方正在看 */}
          <motion.span
            aria-hidden
            className="flex"
            animate={{
              opacity: [1, 0.35, 1],
              color: [current, '#7dd3fc', '#c4b5fd', '#f9a8d4', '#fcd34d', current],
            }}
            transition={{ duration: 2.4, repeat: Infinity, ease: 'linear' }}
          >
            <CheckMarks double />
          </motion.span>
        </span>
      );
    case 'read':
      return (
        <span title={title} aria-label={title} className="text-emerald-400">
          <CheckMarks double />
        </span>
      );
  }
}

/** 回复消息气泡顶部的引用块；被引用的消息本地不存在时给出占位提示 */
function QuoteBlock({
  target,
  mine,
  onJump,
}: {
  target: ChatMessage | undefined;
  mine: boolean;
  onJump: (target: ChatMessage) => void;
}) {
  const tone = mine
    ? 'border-accent/50 bg-accent-soft text-accent'
    : 'border-line border-l-accent bg-surface-muted text-ink-muted';
  if (!target) {
    return <div className={`rounded-lg border-l-2 px-2.5 py-1.5 text-xs ${tone}`}>引用内容不可用</div>;
  }
  return (
    <button
      type="button"
      title="跳转到被回复的消息"
      onClick={() => onJump(target)}
      className={`w-full cursor-pointer rounded-lg border-l-2 px-2.5 py-1.5 text-left motion-safe:transition hover:brightness-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${tone}`}
    >
      <strong className="block text-[0.7rem] font-semibold">{target.sender ?? '对方'}</strong>
      <span className="line-clamp-2 block text-xs">{quoteSummary(target)}</span>
    </button>
  );
}

const timeFormatter = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
});

function isSameGroup(previous: ChatMessage | undefined, current: ChatMessage) {
  if (!previous) return false;
  if (previous.kind === 'system' || previous.kind === 'over-card') return false;
  if (current.kind === 'system' || current.kind === 'over-card') return false;
  if (previous.kind !== current.kind || previous.sender !== current.sender) return false;
  if (previous.sentAtUnixMs === undefined || current.sentAtUnixMs === undefined) return false;

  const interval = current.sentAtUnixMs - previous.sentAtUnixMs;
  return interval >= 0 && interval <= GROUP_WINDOW_MS;
}

const hasCopythat = (message: ChatMessage) =>
  (message.reactions ?? []).some((entry) => entry.reaction === 'copythat');

const hasSelfReaction = (message: ChatMessage, reaction: ReactionKey) =>
  (message.reactions ?? []).some((entry) => entry.reaction === reaction && entry.self);

interface ReactionPanelProps {
  message: ChatMessage | null;
  referenceElement: HTMLDivElement | null;
  onClose: () => void;
  onReaction: (message: ChatMessage, reaction: ReactionKey) => void;
}

function ReactionPanel({ message, referenceElement, onClose, onReaction }: ReactionPanelProps) {
  const open = message !== null;
  const { refs, floatingStyles, context } = useFloating({
    open,
    elements: { reference: referenceElement },
    onOpenChange: (nextOpen, _event, reason) => {
      if (nextOpen) return;
      onClose();
      if (reason === 'escape-key') referenceElement?.focus();
    },
    placement: 'top-start',
    strategy: 'fixed',
    transform: false,
    middleware: [offset(8)],
    whileElementsMounted: autoUpdate,
  });
  const dismiss = useDismiss(context, { enabled: open });
  const { getFloatingProps } = useInteractions([dismiss]);

  return (
    <FloatingPortal>
      <AnimatePresence>
        {message && (
          <motion.div
            key="message-reaction-panel"
            id="message-reaction-panel"
            ref={refs.setFloating}
            style={{ ...floatingStyles, transformOrigin: 'top left' }}
            initial={{ opacity: 0, scale: 0.9 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.9 }}
            transition={springPop}
            role="group"
            aria-label="添加回应"
            className="z-50 flex origin-top-left gap-0.5 rounded-full border border-line bg-surface p-0.5 shadow-lg"
            {...getFloatingProps()}
          >
            {(message.attachment
              ? REACTION_ORDER.filter((reaction) => reaction !== 'copythat')
              : REACTION_ORDER
            ).map((reaction) => {
              const active = hasSelfReaction(message, reaction);
              return (
                <button
                  key={reaction}
                  type="button"
                  autoFocus={reaction === 'like'}
                  aria-pressed={active}
                  aria-label={REACTION_ARIA[reaction]}
                  title={REACTION_ARIA[reaction]}
                  onClick={() => onReaction(message, reaction)}
                  className={`min-h-7 min-w-7 cursor-pointer rounded-full border px-1.5 py-0.5 text-xs whitespace-nowrap motion-safe:transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${
                    active
                      ? 'border-accent bg-accent-soft font-medium text-accent'
                      : 'border-line bg-surface text-ink hover:border-accent/60 hover:bg-surface-muted'
                  }`}
                >
                  <span aria-hidden="true">{REACTION_EMOJI[reaction]}</span>
                </button>
              );
            })}
          </motion.div>
        )}
      </AnimatePresence>
    </FloatingPortal>
  );
}

function ReactionChip({
  reactionKey,
  count,
  self,
}: {
  reactionKey: ReactionKey;
  count: number;
  self: boolean;
}) {
  // 仅在计数增加时触发表情跳动，取消（计数递减）时保持原样不跳动
  const prevCount = useRef(0);
  const increments = useRef(0);
  if (count > prevCount.current) increments.current += 1;
  prevCount.current = count;
  return (
    // layout="position" 只补间位置不碰 scale，避免与下方缩放动画冲突
    <motion.span
      layout="position"
      initial={{ opacity: 0, scale: 0.9 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, y: 4, transition: chipExit }}
      transition={springPop}
      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs shadow-md ${
        self ? 'border-accent/70 bg-accent-soft text-accent' : 'border-line bg-surface text-ink'
      }`}
    >
      <motion.span
        key={`pulse-${increments.current}`}
        initial={{ scale: 1, y: 0 }}
        animate={{ scale: [1, emojiMaxScale, 1], y: [0, -2, 0] }}
        transition={emojiPulse}
        className="inline-block"
      >
        {REACTION_EMOJI[reactionKey]}
      </motion.span>
      {count > 1 && <b className="inline-block font-semibold text-ink-muted">×{count}</b>}
    </motion.span>
  );
}

function ReactionChips({ message, mine }: { message: ChatMessage; mine: boolean }) {
  const entries = message.reactions ?? [];
  if (entries.length === 0) return null;
  const counts = new Map<ReactionKey, { count: number; self: boolean }>();
  for (const entry of entries) {
    if (!(entry.reaction in REACTION_EMOJI)) continue;
    const key = entry.reaction as ReactionKey;
    const current = counts.get(key) ?? { count: 0, self: false };
    counts.set(key, { count: current.count + 1, self: current.self || entry.self });
  }
  if (counts.size === 0) return null;
  return (
    <div
      className={`mt-1 flex max-w-[min(23rem,80vw)] flex-wrap gap-1 ${
        mine ? 'justify-end' : 'justify-start'
      }`}
      aria-label="消息回应"
    >
      {/* popLayout 让退出元素立即脱离文档流，补位重排与进出场动画同时进行 */}
      <AnimatePresence mode="popLayout">
        {REACTION_ORDER.filter((key) => counts.has(key)).map((key) => (
          <ReactionChip
            key={key}
            reactionKey={key}
            count={counts.get(key)!.count}
            self={counts.get(key)!.self}
          />
        ))}
      </AnimatePresence>
    </div>
  );
}

export function MessageList({
  messages,
  hiddenMessageId,
  onRespondOver,
  onToggleReaction,
  onReading,
  onReadingEnd,
  onCancelImage,
  onReply,
  onRecall,
  canRecall = true,
  showStatus = true,
  recallConfirmUid,
  onRecallConfirm,
  onRecallCancel,
  onOpenImage,
  onSaveFile,
  onOpenLink,
}: MessageListProps) {
  const listRef = useRef<HTMLOListElement>(null);
  const bubbleRefs = useRef(new Map<string, HTMLDivElement>());
  // 密文正文的解码/回退句柄；hover 热区是气泡本身而非文本
  const cipherRefs = useRef(new Map<string, CipherTextHandle>());
  const stickToBottom = useRef(true);
  // 已渲染过的消息 id：用于识别新到达的消息（issue #16）
  const seenMessageIds = useRef(new Set<string>());
  const [unseenCount, setUnseenCount] = useState(0);
  const [stamped, setStamped] = useState<string[]>([]);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [activeReactionId, setActiveReactionId] = useState<string | null>(null);
  // 记录上一帧每条消息的 copythat 状态：新增时触发印章（本地/远端一致），取消不触发
  const copythatState = useRef(new Map<string, boolean>());
  const activeReactionMessage =
    messages.find(
      (message) =>
        message.id === activeReactionId && message.kind === 'theirs' && message.uid !== undefined,
    ) ?? null;
  const activeReferenceElement = activeReactionId
    ? (bubbleRefs.current.get(activeReactionId) ?? null)
    : null;
  const overRequest = messages.find((message) => message.kind === 'over-card');

  // 自动贴底用瞬时滚动：平滑滚动会在途中触发 scroll 事件，被误判为“翻阅历史”而停止跟随
  const pinToBottom = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    list.style.scrollBehavior = 'auto';
    list.scrollTop = list.scrollHeight;
    list.style.scrollBehavior = '';
  }, []);

  // 贴底时跟随新消息；翻阅历史时只累计对方新消息数，不打断滚动（issue #16）
  useEffect(() => {
    const seen = seenMessageIds.current;
    if (messages.length === 0) {
      // 会话结束或切换会清空消息，未读计数一并重置
      seen.clear();
      stickToBottom.current = true;
      setUnseenCount(0);
      return;
    }
    const fresh = messages.filter((message) => !seen.has(message.id));
    for (const message of messages) seen.add(message.id);
    if (fresh.some((message) => message.kind === 'mine')) {
      // 自己发送的消息总是回到最新位置
      stickToBottom.current = true;
      setUnseenCount(0);
    } else if (!stickToBottom.current) {
      const inbound = fresh.filter((message) => message.kind === 'theirs').length;
      if (inbound > 0) setUnseenCount((count) => count + inbound);
    }
    if (stickToBottom.current) pinToBottom();
  }, [messages, pinToBottom]);

  // 底部提示条出现、窗口缩放等导致消息区可视高度变化时，贴底状态继续保持最新消息可见
  useEffect(() => {
    const list = listRef.current;
    if (!list || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (stickToBottom.current) pinToBottom();
    });
    observer.observe(list);
    return () => observer.disconnect();
  }, [pinToBottom]);

  useEffect(() => {
    const current = new Map<string, boolean>();
    for (const message of messages) {
      if (message.uid === undefined) continue;
      current.set(message.uid, hasCopythat(message));
    }
    const previous = copythatState.current;
    const newlyStamped: string[] = [];
    for (const [uid, active] of current) {
      if (active && !previous.get(uid)) newlyStamped.push(uid);
    }
    copythatState.current = current;
    if (newlyStamped.length === 0) return;
    for (const uid of newlyStamped) {
      window.setTimeout(
        () => setStamped((list) => list.filter((entry) => entry !== uid)),
        STAMP_DURATION_MS,
      );
    }
    setStamped((list) => [...new Set([...list, ...newlyStamped])]);
  }, [messages]);

  useEffect(() => {
    if (activeReactionId && !activeReactionMessage) setActiveReactionId(null);
  }, [activeReactionId, activeReactionMessage]);

  const handleCopyThat = (message: ChatMessage) => {
    if (!message.uid) return;
    if (!hasSelfReaction(message, 'copythat')) {
      void writeText(message.content).catch(() => undefined);
    }
    onToggleReaction(message.uid, 'copythat');
  };

  const handleReaction = (message: ChatMessage, reaction: ReactionKey) => {
    if (reaction === 'copythat') handleCopyThat(message);
    else if (message.uid) onToggleReaction(message.uid, reaction);
    setActiveReactionId(null);
    bubbleRefs.current.get(message.id)?.focus();
  };

  const followBottom = () => {
    if (stickToBottom.current) pinToBottom();
  };

  // 点击「N 条新消息」：平滑滚回最新并清零（滚动过渡由容器 scroll-behavior 负责）
  const jumpToLatest = () => {
    const list = listRef.current;
    if (!list) return;
    stickToBottom.current = true;
    list.scrollTop = list.scrollHeight;
    setUnseenCount(0);
  };

  // 点击引用块：滚动到原消息并短暂高亮
  const jumpToMessage = (target: ChatMessage) => {
    bubbleRefs.current.get(target.id)?.scrollIntoView?.({ block: 'center' });
    setHighlightedId(target.id);
  };

  useEffect(() => {
    if (!highlightedId) return;
    const timer = window.setTimeout(() => setHighlightedId(null), HIGHLIGHT_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [highlightedId]);

  return (
    <>
      <div className="chat-backdrop relative flex min-h-0 flex-col">
        <div className="relative flex min-h-0 flex-1 flex-col">
        <ol
          ref={listRef}
          className="m-0 flex min-h-0 flex-1 list-none flex-col overflow-x-clip overflow-y-auto px-3 pb-2.5 pt-4 [scrollbar-gutter:stable] [scroll-behavior:smooth]"
          aria-label="聊天记录"
          aria-live="polite"
          aria-relevant="additions"
          role="list"
          // 屏蔽 WebView 自带的右键菜单（另存为 / 复制图片 / 共享等），避免明文外泄，也避免“共享”面板卡住页面
          onContextMenu={(event) => event.preventDefault()}
          onScroll={(event) => {
            const list = event.currentTarget;
            const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 32;
            stickToBottom.current = nearBottom;
            // 回到底部后隐藏「新消息」提示
            if (nearBottom) setUnseenCount(0);
          }}
        >
      {messages.map((message, index) => {
        if (message.kind === 'over-card') return null;
        if (message.kind === 'system') {
          return (
            <motion.li
              key={message.id}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.2, ease: 'easeOut' }}
              className="mx-auto mt-4 max-w-[90%] px-2 py-1 text-center text-xs italic leading-relaxed text-ink-muted [overflow-wrap:anywhere] first:mt-0"
            >
              {message.content}
            </motion.li>
          );
        }
        const mine = message.kind === 'mine';
        const transferringAttachment =
          message.attachment?.status === 'sending' || message.attachment?.status === 'receiving';
        // 文件消息的撤回入口由 FILE_RECALL_ENABLED 控制（撤回链路本身对文件可用）
        const recallUid =
          mine &&
          message.uid &&
          !transferringAttachment &&
          (FILE_RECALL_ENABLED || !isFileAttachment(message.attachment ?? {}))
            ? message.uid
            : undefined;
        const isGroupStart = !isSameGroup(messages[index - 1], message);
        const sentAt = message.sentAtUnixMs ?? Date.now();
        const formattedTime = timeFormatter.format(sentAt);
        const stampedNow = message.uid !== undefined && stamped.includes(message.uid);
        const quoted = message.replyTo
          ? messages.find((entry) => entry.uid === message.replyTo)
          : undefined;
        const highlighted = message.id === highlightedId;
        const hiddenForTransfer = message.id === hiddenMessageId;
        return (
          <motion.li
            key={message.id}
            initial={
              hiddenForTransfer
                ? false
                : { opacity: 0, y: -14, x: mine ? 10 : -10, scale: 0.95 }
            }
            animate={{ opacity: 1, y: 0, x: 0, scale: 1 }}
            transition={springEnter}
            className={`group relative flex w-full flex-col ${
              isGroupStart ? 'mt-4' : 'mt-1.5'
            } ${mine ? 'items-end' : 'items-start'} first:mt-0 ${
              hiddenForTransfer ? 'invisible' : ''
            }`}
          >
            {isGroupStart && (
              <div className="mx-2 mb-0.5 text-[0.68rem] text-ink-muted">
                {message.sender} ·{' '}
                <time dateTime={new Date(sentAt).toISOString()}>{formattedTime}</time>
              </div>
            )}
            <div
              data-bubble-id={message.id}
              ref={(element) => {
                if (element) bubbleRefs.current.set(message.id, element);
                else bubbleRefs.current.delete(message.id);
              }}
              onMouseEnter={() => {
                cipherRefs.current.get(message.id)?.decode();
                if (!mine && message.uid) onReading?.(message.uid);
              }}
              onMouseLeave={() => {
                cipherRefs.current.get(message.id)?.revert();
                if (!mine && message.uid) onReadingEnd?.(message.uid);
              }}
              tabIndex={!mine && message.uid ? 0 : undefined}
              role={!mine && message.uid ? 'group' : undefined}
              aria-label={
                !mine && message.uid
                  ? message.attachment
                    ? '消息：图片'
                    : message.preview
                      ? '消息：链接'
                      : `消息：${message.content}`
                  : undefined
              }
              aria-keyshortcuts={!mine && message.uid ? 'Shift+F10' : undefined}
              aria-expanded={!mine && message.uid ? activeReactionId === message.id : undefined}
              aria-controls={activeReactionId === message.id ? 'message-reaction-panel' : undefined}
              onContextMenu={(event) => {
                if (mine || !message.uid) return;
                event.preventDefault();
                setActiveReactionId(message.id);
              }}
              onKeyDown={(event) => {
                if (mine || !message.uid) return;
                if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
                event.preventDefault();
                setActiveReactionId(message.id);
              }}
              className={`relative inline-flex max-w-[min(23rem,80%)] flex-col rounded-2xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${
                highlighted ? 'ring-2 ring-accent ring-offset-1' : ''
              } ${
                // 链接卡片由气泡原位生长而成：外框保持不动，内边距与底色平滑过渡
                message.attachment
                  ? ''
                  : message.preview
                    ? mine
                      ? 'gap-1.5 bg-gradient-to-br from-accent to-accent-strong shadow-sm'
                      : 'gap-1.5 border border-line bg-surface shadow-sm'
                    : mine
                      ? 'gap-1.5 bg-gradient-to-br from-accent to-accent-strong px-3 py-2 text-white shadow-sm'
                      : 'gap-1.5 border border-line bg-surface px-3 py-2 text-ink shadow-sm'
              } motion-safe:transition-[padding,background-color,border-color,box-shadow] motion-safe:duration-300 ${
                mine ? 'rounded-tr-sm' : 'rounded-tl-sm'
              }`}
            >
              {/* 本端的链接卡片：渐变底上淡入一层卡片底色，避免底色瞬间切换 */}
              {message.preview && mine && !message.attachment && (
                <motion.span
                  aria-hidden="true"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  transition={{ duration: 0.3 }}
                  className="pointer-events-none absolute inset-0 rounded-[inherit]"
                  style={{
                    background: 'color-mix(in srgb, var(--sc-accent-soft) 40%, var(--sc-surface))',
                  }}
                />
              )}
              {message.attachment ? (
                <div className="flex flex-col gap-1.5">
                  {message.replyTo && (
                    <QuoteBlock target={quoted} mine={mine} onJump={jumpToMessage} />
                  )}
                  {isFileAttachment(message.attachment) ? (
                    <FileMessage
                      message={message}
                      mine={mine}
                      onSave={onSaveFile ?? (() => {})}
                      onCancel={onCancelImage ?? (() => {})}
                    />
                  ) : (
                    <ImageMessage
                      message={message}
                      mine={mine}
                      onOpen={(url) => onOpenImage?.(url, message.uid)}
                      onCancel={onCancelImage ?? (() => {})}
                      onLoad={followBottom}
                    />
                  )}
                </div>
              ) : (
                <>
                  {message.replyTo && (
                    <QuoteBlock target={quoted} mine={mine} onJump={jumpToMessage} />
                  )}
                  <AnimatePresence initial={false}>
                    {message.preview ? (
                      <motion.div
                        key="link-card"
                        initial={{ height: 0, opacity: 0 }}
                        animate={{ height: 'auto', opacity: 1 }}
                        transition={springEnter}
                        className="relative"
                      >
                        <LinkCard
                          preview={message.preview}
                          framed={false}
                          onOpen={onOpenLink ?? (() => {})}
                        />
                      </motion.div>
                    ) : (
                      <motion.div
                        key="text"
                        exit={{ height: 0, opacity: 0 }}
                        transition={{ duration: 0.2, ease: 'easeOut' }}
                        className={`relative ${mine ? 'text-white' : ''}`}
                      >
                        <div
                          data-message-content
                          className="text-sm leading-relaxed whitespace-pre-wrap select-text [overflow-wrap:anywhere]"
                        >
                          <CipherText
                            ref={(handle) => {
                              if (handle) cipherRefs.current.set(message.id, handle);
                              else cipherRefs.current.delete(message.id);
                            }}
                            text={message.content}
                          />
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                  {mine && showStatus && message.status && (
                    <span
                      className={`relative self-end leading-none motion-safe:transition-colors motion-safe:duration-300 ${
                        message.preview ? 'text-ink-muted' : ''
                      }`}
                    >
                      <MessageStatusIcon
                        status={message.status}
                        onSurface={Boolean(message.preview)}
                      />
                    </span>
                  )}
                </>
              )}
              {message.uid && (
                <div
                  className={`absolute top-1/2 flex -translate-y-1/2 items-center gap-1.5 opacity-0 motion-safe:transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 ${
                    mine ? 'right-full mr-2 flex-row-reverse' : 'left-full ml-2'
                  }`}
                >
                  {!isGroupStart && (
                    <time
                      dateTime={new Date(sentAt).toISOString()}
                      className="pointer-events-none text-[0.68rem] whitespace-nowrap text-ink-muted"
                    >
                      {formattedTime}
                    </time>
                  )}
                  {onReply && (
                    <button
                      type="button"
                      aria-label="回复这条消息"
                      title="回复"
                      onClick={() => onReply(message.uid!)}
                      className="pointer-events-none flex size-7 cursor-pointer items-center justify-center rounded-full border border-line bg-surface text-ink-muted shadow-sm hover:border-accent/60 hover:bg-surface-muted hover:text-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus group-hover:pointer-events-auto group-focus-within:pointer-events-auto [@media(hover:none)]:pointer-events-auto"
                    >
                      <svg
                        viewBox="0 0 24 24"
                        aria-hidden="true"
                        className="size-3.5"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z" />
                        <path d="M5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z" />
                      </svg>
                    </button>
                  )}
                  {onRecall && recallUid && (
                    <button
                      type="button"
                      aria-label="撤回这条消息"
                      title={canRecall ? '撤回' : '对方版本过低，不支持撤回'}
                      disabled={!canRecall}
                      onClick={() => onRecall(recallUid)}
                      className={`${canRecall ? 'cursor-pointer hover:border-accent/60 hover:bg-surface-muted hover:text-accent' : 'cursor-not-allowed opacity-50'} pointer-events-none flex size-7 items-center justify-center rounded-full border border-line bg-surface text-ink-muted shadow-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus group-hover:pointer-events-auto group-focus-within:pointer-events-auto [@media(hover:none)]:pointer-events-auto`}
                    >
                      <svg
                        viewBox="0 0 24 24"
                        aria-hidden="true"
                        className="size-3.5"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M9 14 4 9l5-5" />
                        <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
                      </svg>
                    </button>
                  )}
                </div>
              )}
              {stampedNow && (
                <motion.span
                  initial={{ opacity: 0, scale: 2.4, rotate: -10 }}
                  animate={{
                    opacity: [0, 1, 1, 0],
                    scale: [2.4, 1, 1.08, 1],
                    rotate: [-10, -3, -1.8, -3],
                  }}
                  transition={{
                    duration: STAMP_DURATION_MS / 1000,
                    times: [0, 0.18, 0.3, 1],
                    ease: 'easeOut',
                  }}
                  className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-2xl border-2 border-over bg-surface/80 font-mono text-sm font-bold tracking-[0.12em] text-over"
                  role="img"
                  aria-label="Copy that"
                >
                  COPY THAT ✓
                </motion.span>
              )}
            </div>
            <ReactionChips message={message} mine={mine} />
          </motion.li>
        );
      })}
        </ol>
        {/* 翻阅历史时的新消息提示：始终悬浮在列表底部居中（issue #16） */}
        <AnimatePresence>
          {unseenCount > 0 && (
            <motion.button
              key="jump-to-latest"
              type="button"
              initial={{ opacity: 0, y: 10, scale: 0.9 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 8, scale: 0.95, transition: chipExit }}
              transition={springPop}
              onClick={jumpToLatest}
              aria-label={`跳转到最新消息，${unseenCount} 条新消息`}
              className="absolute inset-x-0 bottom-3 z-20 mx-auto flex w-fit cursor-pointer items-center gap-1 rounded-full border border-line bg-surface px-3 py-1.5 text-xs font-medium text-accent shadow-lg motion-safe:transition hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
            >
              <svg
                viewBox="0 0 24 24"
                aria-hidden="true"
                className="size-3.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="m6 9 6 6 6-6" />
              </svg>
              {unseenCount} 条新消息
            </motion.button>
          )}
        </AnimatePresence>
        </div>
        {overRequest && (
          <motion.section
            aria-label="OVER 通话确认"
            aria-live="polite"
            initial={{ opacity: 0, y: 18 }}
            animate={{ opacity: 1, y: 0 }}
            transition={springEnter}
            className="z-30 shrink-0 border-t border-over/40 bg-surface px-3 py-3 shadow-[0_-8px_24px_rgba(15,23,42,0.12)]"
          >
            <div className="mx-auto flex w-full max-w-2xl flex-wrap items-center justify-center gap-x-4 gap-y-2.5">
              <div className="text-center">
                <strong className="block text-sm font-semibold text-over">
                  OVER！要结束这次通话吗？
                </strong>
                <span className="text-xs text-ink-muted">双方都同意才会挂断</span>
              </div>
              <div className="flex justify-center gap-2.5">
                <button type="button" className={buttonOver} onClick={() => onRespondOver(true)}>
                  OVER，拜拜
                </button>
                <button
                  type="button"
                  className={buttonSecondary}
                  onClick={() => onRespondOver(false)}
                >
                  不 OVER，继续聊
                </button>
              </div>
            </div>
          </motion.section>
        )}
        {onRecallConfirm && recallConfirmUid && (
          <motion.section
            aria-label="撤回确认"
            aria-live="polite"
            initial={{ opacity: 0, y: 18 }}
            animate={{ opacity: 1, y: 0 }}
            transition={springEnter}
            className="z-30 shrink-0 border-t border-line bg-surface px-3 py-3 shadow-[0_-8px_24px_rgba(15,23,42,0.12)]"
          >
            <div className="mx-auto flex w-full max-w-2xl flex-wrap items-center justify-center gap-x-4 gap-y-2.5">
              <div className="text-center">
                <strong className="block text-sm font-semibold text-ink">确认撤回这条消息？</strong>
                <span className="text-xs text-ink-muted">
                  对方版本未声明是否支持撤回：若为 1.9.0 可正常撤回；若为 1.8.0 及更早版本，撤回会导致会话断开
                </span>
              </div>
              <div className="flex justify-center gap-2.5">
                <button type="button" className={buttonOver} onClick={onRecallConfirm}>
                  仍然撤回
                </button>
                <button type="button" className={buttonSecondary} onClick={onRecallCancel}>
                  取消
                </button>
              </div>
            </div>
          </motion.section>
        )}
      </div>
      <ReactionPanel
        message={activeReactionMessage}
        referenceElement={activeReferenceElement}
        onClose={() => setActiveReactionId(null)}
        onReaction={handleReaction}
      />
    </>
  );
}
