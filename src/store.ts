import type {
  ConnectionState,
  LinkPreviewMeta,
  MessageStatus,
  SessionEvent,
  SessionSnapshot,
} from './types';

export type OverPhase = 'idle' | 'waiting' | 'peer-asking';
export type MessageKind = 'mine' | 'theirs' | 'system' | 'over-card';

export type ReactionKey = 'like' | 'heart' | 'copythat';

export const REACTION_KEYS: ReactionKey[] = ['like', 'heart', 'copythat'];

export type AttachmentStatus =
  | 'sending'
  | 'receiving'
  | 'ready'
  | 'failed'
  | 'cancelled';

export interface Attachment {
  id: string;
  mime: string;
  size: number;
  width?: number;
  height?: number;
  /** 通用文件名；仅文件消息携带 */
  name?: string;
  /** 文件保存对话框是否打开 */
  saving?: boolean;
  /** 已保存到的路径 */
  savedPath?: string;
  url?: string;
  status: AttachmentStatus;
  progress: number;
  error?: string;
}

/** 通用文件（非图片）：内容不进入前端，接收后需保存到本地 */
export const isFileAttachment = (attachment: Pick<Attachment, 'name'>) =>
  typeof attachment.name === 'string' && attachment.name.length > 0;

export interface MessageReaction {
  reaction: string;
  self: boolean;
}

/** 链接消息的卡片；正文恰好是一个链接时才生成，元数据由本机抓取，不随消息传输 */
export interface LinkPreview {
  url: string;
  title: string;
  description?: string;
  siteName?: string;
  /** 页面声明的预览图地址；没有则卡片不显示图片 */
  imageUrl?: string;
  /** 已下载的预览图对象地址；声明了 imageUrl 但这里为空表示仍在下载，null 表示下载失败 */
  image?: string | null;
}

export interface ChatMessage {
  id: string;
  kind: MessageKind;
  sender?: string;
  content: string;
  sentAtUnixMs?: number;
  uid?: string;
  reactions?: MessageReaction[];
  attachment?: Attachment;
  /** 被回复消息的 uid */
  replyTo?: string;
  /** 本端文本消息的发送状态；不展示状态时为 undefined（issue #25） */
  status?: MessageStatus;
  /** 正文恰好是一个链接时，卡片直接作为消息体展示 */
  preview?: LinkPreview;
}

const QUOTE_MAX_CHARS = 80;

/** 消息正文恰好是一个合法的 http(s) 链接时返回它（去掉末尾标点）；夹杂其他内容或有多个链接时返回 null */
export const soleUrl = (content: string): string | null => {
  const match = /^(https?:\/\/\S+)$/i.exec(content.trim());
  if (!match) return null;
  // 紧跟在链接后面的中文等内容（没有空格隔开）不算链接的一部分
  if (!/^[\x21-\x7e]+$/.test(match[1])) return null;
  let url = match[1].replace(/[.,;:!?]+$/, '');
  // 右括号只有在不与左括号配对时才属于句尾标点（如维基百科带括号的地址）
  const open = (url.match(/\(/g) ?? []).length;
  while (url.endsWith(')') && (url.match(/\)/g) ?? []).length > open) {
    url = url.slice(0, -1);
  }
  try {
    new URL(url);
    return url;
  } catch {
    return null;
  }
};

/** 引用块摘要：图片显示占位，文本折叠空白并截断 */
export const quoteSummary = (message: Pick<ChatMessage, 'content' | 'attachment'>) => {
  if (message.attachment) return isFileAttachment(message.attachment) ? '[文件]' : '[图片]';
  const chars = Array.from(message.content.replace(/\s+/g, ' ').trim());
  return chars.length > QUOTE_MAX_CHARS
    ? `${chars.slice(0, QUOTE_MAX_CHARS).join('')}…`
    : chars.join('');
};

/**
 * 文件消息是否开放撤回。撤回链路对文字、图片、文件统一可用，这里只控制入口；
 * 需与 Rust 侧 `protocol::FILE_RECALL_ENABLED` 保持一致。
 */
export const FILE_RECALL_ENABLED = true;

export interface SessionState {
  sessionId: number | null;
  lastSeq: number;
  localSeq: number;
  connectionState: ConnectionState;
  status: string;
  peerName: string;
  /** 对端可确认支持撤回（已声明能力，或按版本推断支持）；其余情况为 false */
  peerSupportsRecall: boolean;
  /** 对端是否支持撤回无法确认：未声明能力且未上报版本（可能是 1.9.0，也可能是更早的不支持版本） */
  peerRecallUnknown: boolean;
  /** 等待用户确认是否强制撤回的消息；非空时显示撤回确认条 */
  recallConfirmUid: string | null;
  /** 对端是否声明支持通用文件传输；旧版对端为 false */
  /** 对端是否声明支持通用文件传输；旧版对端为 false */
  peerSupportsFile: boolean;
  /** 对端是否声明支持消息回执；旧版对端为 false（issue #25） */
  peerSupportsReceipt: boolean;
  /** 对端是否声明支持输入状态指示；旧版对端为 false（issue #25） */
  peerSupportsTyping: boolean;
  /** 对端是否声明支持窗口焦点状态；旧版对端为 false */
  peerSupportsPresence: boolean;
  /** 对端窗口是否在前台；对端未告知（旧版或尚未收到焦点帧）时为 null */
  peerFocused: boolean | null;
  /** 本端偏好：是否发送回执并展示消息状态 */
  receiptsEnabled: boolean;
  /** 本端偏好：是否发送输入状态 */
  typingEnabled: boolean;
  /** 对端正在输入；收到对端消息、断开或超时后清除 */
  peerTyping: boolean;
  /** 收到的、尚未回执已读的消息 uid */
  unreadPeerUids: string[];
  epoch: number;
  fingerprint: string;
  nextRotationUnixMs: number | null;
  generatedCode: string;
  messages: ChatMessage[];
  overPhase: OverPhase;
  overEnding: boolean;
  rekeying: boolean;
}

const PREFS_KEY = 'schat-prefs';

/** 本地偏好（只保存在本机，不进入会话） */
export interface Prefs {
  receiptsEnabled: boolean;
  typingEnabled: boolean;
}

const DEFAULT_PREFS: Prefs = { receiptsEnabled: true, typingEnabled: true };

const loadPrefs = (): Prefs => {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<Prefs>;
    return {
      receiptsEnabled: parsed.receiptsEnabled !== false,
      typingEnabled: parsed.typingEnabled !== false,
    };
  } catch {
    return DEFAULT_PREFS;
  }
};

/** 更新并持久化偏好；存储不可用时仍返回新偏好，仅在本次运行内生效 */
export const savePrefs = (prefs: Prefs): Prefs => {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // 忽略：隐私模式下可能禁止本地存储
  }
  return prefs;
};

export const initialSessionState: SessionState = {
  sessionId: null,
  lastSeq: 0,
  localSeq: 0,
  connectionState: 'idle',
  status: '未连接',
  peerName: '',
  peerSupportsRecall: false,
  peerRecallUnknown: false,
  recallConfirmUid: null,
  peerSupportsFile: false,
  ...loadPrefs(),
  peerSupportsReceipt: false,
  peerSupportsTyping: false,
  peerSupportsPresence: false,
  peerFocused: null,
  peerTyping: false,
  unreadPeerUids: [],
  epoch: 0,
  fingerprint: '',
  nextRotationUnixMs: null,
  generatedCode: '',
  messages: [],
  overPhase: 'idle',
  overEnding: false,
  rekeying: false,
};

export type SessionAction =
  | {
      type: 'session-started';
      sessionId: number;
      status: string;
      roomCode?: string;
    }
  | { type: 'event'; event: SessionEvent }
  | { type: 'snapshot'; snapshot: SessionSnapshot }
  | { type: 'local-message'; sender: string; content: string; uid: string; replyTo?: string }
  | {
      type: 'local-image';
      sender: string;
      uid: string;
      mime: string;
      size: number;
      width?: number;
      height?: number;
      url: string;
    }
  | {
      type: 'local-file';
      sender: string;
      uid: string;
      mime: string;
      name: string;
      size: number;
    }
  | { type: 'attachment-progress'; uid: string; transferred: number; total: number }
  | { type: 'attachment-sent'; uid: string }
  | { type: 'attachment-hydrated'; uid: string; url: string; mime: string; width?: number; height?: number }
  | { type: 'attachment-failed'; uid: string; reason: string }
  | { type: 'attachment-cancelled'; uid: string }
  | { type: 'file-save-started'; uid: string }
  | { type: 'file-saved'; uid: string; path: string }
  | { type: 'file-save-cancelled'; uid: string }
  | { type: 'command-error'; message: string; status?: string }
  | { type: 'over-requested' }
  | { type: 'over-cancelled' }
  | { type: 'over-failed' }
  | { type: 'over-rejected' }
  | { type: 'over-finish'; reason: string }
  | { type: 'over-complete' }
  | { type: 'rekeying'; value: boolean }
  | { type: 'copied'; ok: boolean }
  | { type: 'toggle-reaction'; uid: string; reaction: string }
  | { type: 'link-preview'; uid: string; meta: LinkPreviewMeta }
  /** url 为 null 表示预览图下载失败，卡片退化为无图 */
  | { type: 'link-preview-image'; uid: string; url: string | null }
  | { type: 'recall'; uid: string }
  | { type: 'recall-request'; uid: string }
  | { type: 'recall-confirm-cancel' }
  | { type: 'peer-recall-confirmed' }
  | { type: 'prefs'; prefs: Partial<Prefs> }
  | { type: 'message-sent'; uid: string }
  | { type: 'read-sent'; uids: string[] }
  | { type: 'typing-timeout' }
  | { type: 'local-disconnected' };

const toggleReaction = (messages: ChatMessage[], uid: string, reaction: string, self: boolean) =>
  messages.map((message) => {
    if (message.uid !== uid) return message;
    const reactions = message.reactions ?? [];
    const index = reactions.findIndex((entry) => entry.reaction === reaction && entry.self === self);
    return {
      ...message,
      reactions:
        index >= 0
          ? reactions.filter((_, at) => at !== index)
          : [...reactions, { reaction, self }],
    };
  });

const replaceWithRecall = (
  messages: ChatMessage[],
  uid: string,
  kind: 'mine' | 'theirs',
  content: string,
): ChatMessage[] => {
  let changed = false;
  const next = messages.map((message) => {
    if (message.uid !== uid || message.kind !== kind) return message;
    changed = true;
    return { id: message.id, kind: 'system' as const, content };
  });
  return changed ? next : messages;
};

const updateAttachment = (
  messages: ChatMessage[],
  uid: string,
  update: Partial<Attachment>,
): ChatMessage[] =>
  messages.map((message) =>
    message.uid === uid && message.attachment
      ? { ...message, attachment: { ...message.attachment, ...update } }
      : message,
  );

const updatePreview = (
  messages: ChatMessage[],
  uid: string,
  update: { image: string | null },
): ChatMessage[] =>
  messages.map((message) =>
    message.uid === uid && message.preview
      ? { ...message, preview: { ...message.preview, ...update } }
      : message,
  );

const withSystem = (state: SessionState, content: string): SessionState => {
  const localSeq = state.localSeq + 1;
  return {
    ...state,
    localSeq,
    messages: [
      ...state.messages,
      { id: `system-${state.sessionId ?? 0}-${localSeq}`, kind: 'system', content },
    ],
  };
};

const withoutOverCards = (messages: ChatMessage[]) =>
  messages.filter((message) => message.kind !== 'over-card');

const applySnapshot = (state: SessionState, snapshot: SessionSnapshot): SessionState => {
  if (snapshot.sessionId === null) return state;
  if (state.sessionId !== null && snapshot.sessionId !== state.sessionId) return state;
  if (state.sessionId === snapshot.sessionId && snapshot.seq < state.lastSeq) return state;
  const base = state.sessionId === null
    ? { ...initialSessionState, sessionId: snapshot.sessionId }
    : state;
  const next = {
    ...base,
    lastSeq: snapshot.seq,
    connectionState: snapshot.state,
    status: snapshot.status,
    peerName: snapshot.peerName,
    peerSupportsRecall: snapshot.peerSupportsRecall,
    peerRecallUnknown: snapshot.peerRecallUnknown,
    peerSupportsFile: state.peerSupportsFile,
    peerSupportsReceipt: snapshot.peerSupportsReceipt,
    peerSupportsTyping: snapshot.peerSupportsTyping,
    peerSupportsPresence: snapshot.peerSupportsPresence,
    epoch: snapshot.epoch,
    fingerprint: snapshot.fingerprint,
    nextRotationUnixMs: snapshot.nextRotationUnixMs,
  };
  if (snapshot.peerSupportsRecall) next.recallConfirmUid = null;
  return snapshot.state === 'established' && state.connectionState !== 'established'
    ? withSystem(next, '已连接，通信已加密。')
    : next;
};

const applyEvent = (state: SessionState, event: SessionEvent): SessionState => {
  if (event.sessionId !== state.sessionId || event.seq <= state.lastSeq) return state;
  const current = { ...state, lastSeq: event.seq };

  switch (event.kind) {
    case 'state': {
      const payload = event.payload;
      const next: SessionState = {
        ...current,
        connectionState: payload.state,
        status: payload.status,
        epoch: payload.epoch,
        fingerprint: payload.fingerprint,
        nextRotationUnixMs: payload.nextRotationUnixMs,
      };
      return payload.state === 'established' && state.connectionState !== 'established'
        ? withSystem(next, '已连接，通信已加密。')
        : next;
    }
    case 'message': {
      // 对端消息到达即说明已停止输入；开启回执时记入待回执已读列表（issue #25）
      const trackUnread = state.receiptsEnabled && state.peerSupportsReceipt && !!event.payload.uid;
      return {
        ...current,
        peerTyping: false,
        unreadPeerUids: trackUnread
          ? [...current.unreadPeerUids, event.payload.uid]
          : current.unreadPeerUids,
        messages: [
          ...current.messages,
          {
            id: `remote-${event.sessionId}-${event.seq}`,
            kind: 'theirs',
            sender: event.payload.sender,
            content: event.payload.content,
            sentAtUnixMs: event.payload.sentAtUnixMs,
            uid: event.payload.uid,
            ...(event.payload.replyTo ? { replyTo: event.payload.replyTo } : {}),
          },
        ],
      };
    }
    case 'receipt': {
      // 状态总体只向前推进：解读中、已读不被之后的送达回执覆盖；
      // 例外是已读的消息被对方再次解读（重新移入鼠标）时回到“解读中”，让对方看到重新闪烁
      const rank: Record<MessageStatus, number> = {
        sending: 0,
        sent: 1,
        delivered: 2,
        reading: 3,
        read: 4,
      };
      const next: MessageStatus =
        event.payload.kind === 'read'
          ? 'read'
          : event.payload.kind === 'reading'
            ? 'reading'
            : 'delivered';
      const uids = new Set(event.payload.uids);
      const rereading = event.payload.kind === 'reading';
      return {
        ...current,
        messages: current.messages.map((message) =>
          message.kind === 'mine' &&
          message.uid !== undefined &&
          uids.has(message.uid) &&
          message.status &&
          (rereading || rank[message.status] < rank[next])
            ? { ...message, status: next }
            : message,
        ),
      };
    }
    case 'typing':
      return { ...current, peerTyping: event.payload.active };
    case 'presence':
      return { ...current, peerFocused: event.payload.focused };
    case 'reaction':
      return {
        ...current,
        messages: toggleReaction(current.messages, event.payload.uid, event.payload.reaction, false),
      };
    case 'recall': {
      const uid = event.payload.uid;
      return {
        ...current,
        unreadPeerUids: current.unreadPeerUids.filter((entry) => entry !== uid),
        messages: replaceWithRecall(
          current.messages,
          uid,
          'theirs',
          '对方撤回了一条消息',
        ),
      };
    }
    case 'peer-name':
      return {
        ...current,
        peerName: event.payload.name,
        peerSupportsRecall: event.payload.supportsRecall,
        peerRecallUnknown: event.payload.recallUnknown === true,
        peerSupportsFile: event.payload.supportsFile === true,
        peerSupportsReceipt: event.payload.supportsReceipt === true,
        peerSupportsTyping: event.payload.supportsTyping === true,
        peerSupportsPresence: event.payload.supportsPresence === true,
      };
    case 'key-rotated':
      return {
        ...current,
        epoch: event.payload.epoch,
        fingerprint: event.payload.fingerprint,
        nextRotationUnixMs: event.payload.nextRotationUnixMs,
      };
    case 'over':
      switch (event.payload.kind) {
        case 'request':
          if (state.overPhase !== 'idle') return current;
          return {
            ...current,
            overPhase: 'peer-asking',
            messages: [
              ...current.messages,
              {
                id: `over-${event.sessionId}-${event.seq}`,
                kind: 'over-card',
                content: '对方按下了 OVER，要结束这次通话吗？',
              },
            ],
          };
        case 'reject':
          return withSystem(
            { ...current, overPhase: 'idle', messages: withoutOverCards(current.messages) },
            '对方选择了继续聊天。',
          );
        case 'cancel':
          return withSystem(
            { ...current, overPhase: 'idle', messages: withoutOverCards(current.messages) },
            '对方撤回了 OVER，继续聊天。',
          );
        case 'accept':
          return current;
      }
    case 'attachment-started': {
      const { uid, mime, size, direction, from, name } = event.payload;
      const existing = current.messages.some((message) => message.uid === uid);
      if (existing) {
        return {
          ...current,
          messages: updateAttachment(current.messages, uid, { mime, size, name: name ?? undefined }),
        };
      }
      if (direction !== 'inbound') return current;
      return {
        ...current,
        messages: [
          ...current.messages,
          {
            id: `remote-${event.sessionId}-${event.seq}`,
            kind: 'theirs',
            sender: from,
            content: '',
            sentAtUnixMs: Date.now(),
            uid,
            attachment: {
              id: uid,
              mime,
              size,
              name: name ?? undefined,
              status: 'receiving',
              progress: 0,
            },
          },
        ],
      };
    }
    case 'attachment-progress': {
      const { uid, transferred, total } = event.payload;
      const progress = total > 0 ? Math.min(1, Math.max(0, transferred / total)) : 0;
      return {
        ...current,
        messages: updateAttachment(current.messages, uid, { progress }),
      };
    }
    case 'attachment-sent':
      return {
        ...current,
        messages: updateAttachment(current.messages, event.payload.uid, {
          status: 'ready',
          progress: 1,
        }),
      };
    case 'attachment-ready': {
      const { uid, mime, size, width, height, name, file } = event.payload;
      return {
        ...current,
        messages: updateAttachment(current.messages, uid, {
          mime,
          size,
          width,
          height,
          name: name ?? undefined,
          // 通用文件已完整落盘，无需再拉取内容
          status: file ? 'ready' : 'receiving',
          progress: 1,
        }),
      };
    }
    case 'attachment-failed':
      return {
        ...current,
        messages: updateAttachment(current.messages, event.payload.uid, {
          status: 'failed',
          error: event.payload.reason,
        }),
      };
    case 'disconnected':
      return {
        ...current,
        connectionState: 'closed',
        status: `已断开：${event.payload.reason}`,
        nextRotationUnixMs: null,
        generatedCode: '',
        recallConfirmUid: null,
        peerTyping: false,
        peerFocused: null,
        unreadPeerUids: [],
        overPhase: 'idle',
        overEnding: false,
        rekeying: false,
        messages: withoutOverCards(current.messages),
      };
  }
};

export function sessionReducer(state: SessionState, action: SessionAction): SessionState {
  switch (action.type) {
    case 'session-started':
      return {
        ...initialSessionState,
        sessionId: action.sessionId,
        connectionState: 'connecting',
        status: action.status,
        generatedCode: action.roomCode ?? '',
      };
    case 'event':
      return applyEvent(state, action.event);
    case 'snapshot':
      return applySnapshot(state, action.snapshot);
    case 'local-message': {
      const localSeq = state.localSeq + 1;
      // 仅当本端开启回执且对端支持时展示“发送中 → 已发送 → 已送达 / 已读”
      const trackStatus = state.receiptsEnabled && state.peerSupportsReceipt;
      return {
        ...state,
        localSeq,
        messages: [
          ...state.messages,
          {
            id: `local-${state.sessionId ?? 0}-${localSeq}`,
            kind: 'mine',
            sender: action.sender,
            content: action.content,
            sentAtUnixMs: Date.now(),
            uid: action.uid,
            ...(action.replyTo ? { replyTo: action.replyTo } : {}),
            ...(trackStatus ? { status: 'sending' as const } : {}),
          },
        ],
      };
    }
    case 'local-file': {
      const localSeq = state.localSeq + 1;
      return {
        ...state,
        localSeq,
        messages: [
          ...state.messages,
          {
            id: `local-${state.sessionId ?? 0}-${localSeq}`,
            kind: 'mine',
            sender: action.sender,
            content: '',
            sentAtUnixMs: Date.now(),
            uid: action.uid,
            attachment: {
              id: action.uid,
              mime: action.mime,
              size: action.size,
              name: action.name,
              status: 'sending',
              progress: 0,
            },
          },
        ],
      };
    }
    case 'local-image': {
      const localSeq = state.localSeq + 1;
      return {
        ...state,
        localSeq,
        messages: [
          ...state.messages,
          {
            id: `local-${state.sessionId ?? 0}-${localSeq}`,
            kind: 'mine',
            sender: action.sender,
            content: '',
            sentAtUnixMs: Date.now(),
            uid: action.uid,
            attachment: {
              id: action.uid,
              mime: action.mime,
              size: action.size,
              width: action.width,
              height: action.height,
              url: action.url,
              status: 'sending',
              progress: 0,
            },
          },
        ],
      };
    }
    case 'attachment-progress': {
      const progress =
        action.total > 0 ? Math.min(1, Math.max(0, action.transferred / action.total)) : 0;
      return {
        ...state,
        messages: updateAttachment(state.messages, action.uid, { progress }),
      };
    }
    case 'attachment-sent':
      return {
        ...state,
        messages: updateAttachment(state.messages, action.uid, {
          status: 'ready',
          progress: 1,
        }),
      };
    case 'attachment-hydrated':
      return {
        ...state,
        messages: updateAttachment(state.messages, action.uid, {
          url: action.url,
          mime: action.mime,
          width: action.width,
          height: action.height,
          status: 'ready',
          progress: 1,
          error: undefined,
        }),
      };
    case 'attachment-failed':
      return {
        ...state,
        messages: updateAttachment(state.messages, action.uid, {
          status: 'failed',
          error: action.reason,
        }),
      };
    case 'attachment-cancelled':
      return {
        ...state,
        messages: updateAttachment(state.messages, action.uid, {
          status: 'cancelled',
          error: '已取消',
        }),
      };
    case 'file-save-started':
      return {
        ...state,
        messages: updateAttachment(state.messages, action.uid, { saving: true }),
      };
    case 'file-saved':
      return {
        ...state,
        messages: updateAttachment(state.messages, action.uid, {
          saving: false,
          savedPath: action.path,
        }),
      };
    case 'file-save-cancelled':
      return {
        ...state,
        messages: updateAttachment(state.messages, action.uid, { saving: false }),
      };
    case 'toggle-reaction':
      return {
        ...state,
        messages: toggleReaction(state.messages, action.uid, action.reaction, true),
      };
    case 'link-preview': {
      // 抓取成功后才生成卡片；抓取期间与失败时消息保持普通文本，不会出现骨架再消失的闪动
      const meta = action.meta;
      return {
        ...state,
        messages: state.messages.map((message) => {
          if (message.uid !== action.uid || message.preview) return message;
          // 卡片打开的是正文里写的地址；Rust 返回的 url 是跳转后的最终地址，仅用于补全预览图
          return {
            ...message,
            preview: {
              url: message.content.trim(),
              title: meta.title,
              ...(meta.description ? { description: meta.description } : {}),
              ...(meta.siteName ? { siteName: meta.siteName } : {}),
              ...(meta.imageUrl ? { imageUrl: meta.imageUrl } : { image: null }),
            },
          };
        }),
      };
    }
    case 'link-preview-image':
      return {
        ...state,
        messages: updatePreview(state.messages, action.uid, { image: action.url }),
      };
    case 'recall':
      return {
        ...state,
        messages: replaceWithRecall(state.messages, action.uid, 'mine', '你撤回了一条消息'),
      };
    case 'recall-request':
      return { ...state, recallConfirmUid: action.uid };
    case 'recall-confirm-cancel':
      return { ...state, recallConfirmUid: null };
    case 'peer-recall-confirmed':
      // 对端能力未知时由用户确认过一次，本次会话内不再重复询问
      return { ...state, peerSupportsRecall: true, peerRecallUnknown: false, recallConfirmUid: null };
    case 'command-error':
      return withSystem({ ...state, ...(action.status ? { status: action.status } : {}) }, action.message);
    case 'over-requested':
      return { ...state, overPhase: 'waiting' };
    case 'over-cancelled':
      return withSystem({ ...state, overPhase: 'idle' }, '你撤回了 OVER，继续聊天。');
    case 'over-failed':
      return { ...state, overPhase: 'idle' };
    case 'over-rejected':
      return withSystem(
        { ...state, overPhase: 'idle', messages: withoutOverCards(state.messages) },
        '你选择了继续聊天。',
      );
    case 'over-finish':
      return withSystem(
        {
          ...state,
          overPhase: 'idle',
          overEnding: true,
          status: '通话已结束（OVER）',
          messages: withoutOverCards(state.messages),
        },
        '通话已结束，回见！',
      );
    case 'over-complete':
      return { ...state, messages: [], generatedCode: '' };
    case 'rekeying':
      return { ...state, rekeying: action.value };
    case 'copied':
      return {
        ...state,
        status: action.ok
          ? '房间码已复制，通过你信任的渠道发给对方即可'
          : '复制失败，请手动选中房间码复制',
      };
    case 'local-disconnected':
      return {
        ...state,
        connectionState: 'closed',
        status: '已断开：本地主动断开',
        generatedCode: '',
        nextRotationUnixMs: null,
        peerTyping: false,
        peerFocused: null,
        unreadPeerUids: [],
        overPhase: 'idle',
        overEnding: false,
      };
    case 'message-sent':
      return {
        ...state,
        messages: state.messages.map((message) =>
          message.uid === action.uid && message.kind === 'mine' && message.status === 'sending'
            ? { ...message, status: 'sent' }
            : message,
        ),
      };
    case 'read-sent': {
      const uids = new Set(action.uids);
      return { ...state, unreadPeerUids: state.unreadPeerUids.filter((uid) => !uids.has(uid)) };
    }
    case 'typing-timeout':
      return state.peerTyping ? { ...state, peerTyping: false } : state;
    case 'prefs': {
      const prefs = savePrefs({
        receiptsEnabled: state.receiptsEnabled,
        typingEnabled: state.typingEnabled,
        ...action.prefs,
      });
      // 关闭后只是不展示状态（由界面隐藏），消息上的状态继续保留，重新打开时可回显；
      // 但不再为已收到的消息补发已读
      return {
        ...state,
        ...prefs,
        unreadPeerUids: prefs.receiptsEnabled ? state.unreadPeerUids : [],
      };
    }
  }
}

export const isConnected = (state: SessionState) => state.connectionState === 'established';
export const isBusy = (state: SessionState) =>
  state.connectionState === 'listening' ||
  state.connectionState === 'connecting' ||
  state.connectionState === 'handshaking';

export function formatCountdown(nextRotationUnixMs: number | null, now: number): string {
  if (nextRotationUnixMs === null) return '--:--:--';
  const total = Math.max(0, Math.ceil((nextRotationUnixMs - now) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return [hours, minutes, seconds].map((part) => String(part).padStart(2, '0')).join(':');
}
