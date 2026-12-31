export type ConnectionState =
  | 'idle'
  | 'listening'
  | 'connecting'
  | 'handshaking'
  | 'established'
  | 'closed';

export type OverKind = 'request' | 'accept' | 'reject' | 'cancel';

export interface CreateRoomParams {
  displayName: string;
  /** 升级重启后恢复原房间（issue #47）：按该房间码在同一端口用同一 PSK 重新监听 */
  restoreRoomCode?: string;
}

/** 升级前保存的会话上下文（issue #47）；取出即删除，只会返回一次 */
export interface SessionRestore {
  role: 'host' | 'join';
  roomCode: string;
  displayName: string;
  savedAtUnixMs: number;
}

export interface JoinRoomParams {
  roomCode: string;
  displayName: string;
}

export interface CreateRoomResult {
  sessionId: number;
  roomCode: string;
}

export interface JoinRoomResult {
  sessionId: number;
}

export interface StatePayload {
  state: ConnectionState;
  status: string;
  epoch: number;
  fingerprint: string;
  nextRotationUnixMs: number | null;
}

export interface MessagePayload {
  uid: string;
  sender: string;
  content: string;
  sentAtUnixMs: number;
  /** 被回复消息的 uid，普通消息为 null */
  replyTo?: string | null;
}

export interface AttachmentStartedPayload {
  uid: string;
  mime: string;
  size: number;
  chunks: number;
  direction: 'inbound' | 'outbound';
  from: string;
  /** 通用文件名；图片为空 */
  name?: string | null;
}

export interface AttachmentProgressPayload {
  uid: string;
  transferred: number;
  total: number;
}

export interface AttachmentReadyPayload {
  uid: string;
  mime: string;
  size: number;
  width: number;
  height: number;
  name?: string | null;
  /** 为 true 表示通用文件：内容在本地临时文件中，需要用户点击保存 */
  file?: boolean;
}

export interface AttachmentFailedPayload {
  uid: string;
  reason: string;
}

export interface KeyPayload {
  epoch: number;
  fingerprint: string;
  nextRotationUnixMs: number | null;
}

/** Rust 侧抓取到的链接元数据（Open Graph 标签，缺失时回退到 title / meta description） */
export interface LinkPreviewMeta {
  url: string;
  title: string;
  description?: string | null;
  siteName?: string | null;
  /** 页面声明的预览图地址（已补全为绝对地址）；没有则为空 */
  imageUrl?: string | null;
}

/** 本端文本消息的状态（issue #25）；对端不支持回执或本端关闭回执时不展示 */
export type MessageStatus = 'sending' | 'sent' | 'delivered' | 'reading' | 'read';

export interface ReceiptPayload {
  /** `delivered`（已送达）、`reading`（对方正在解读）或 `read`（已读） */
  kind: 'delivered' | 'reading' | 'read';
  /** 本端发送过的消息 uid；其它标识由 Rust 侧过滤 */
  uids: string[];
}

export interface SessionSnapshot {
  sessionId: number | null;
  seq: number;
  state: ConnectionState;
  status: string;
  peerName: string;
  peerSupportsRecall: boolean;
  peerRecallUnknown: boolean;
  peerSupportsReceipt: boolean;
  peerSupportsTyping: boolean;
  peerSupportsPresence: boolean;
  epoch: number;
  fingerprint: string;
  nextRotationUnixMs: number | null;
}

interface EventEnvelope {
  sessionId: number;
  seq: number;
}

export type SessionEvent = EventEnvelope &
  (
    | { kind: 'state'; payload: StatePayload }
    | { kind: 'message'; payload: MessagePayload }
    | { kind: 'peer-name'; payload: { name: string; supportsRecall: boolean; recallUnknown?: boolean; supportsFile?: boolean; supportsReceipt?: boolean; supportsTyping?: boolean; supportsPresence?: boolean } }
    | { kind: 'receipt'; payload: ReceiptPayload }
    | { kind: 'typing'; payload: { active: boolean } }
    | { kind: 'presence'; payload: { focused: boolean } }
    | { kind: 'key-rotated'; payload: KeyPayload }
    | { kind: 'over'; payload: { kind: OverKind } }
    | { kind: 'reaction'; payload: { uid: string; reaction: string } }
    | { kind: 'recall'; payload: { uid: string } }
    | { kind: 'attachment-started'; payload: AttachmentStartedPayload }
    | { kind: 'attachment-progress'; payload: AttachmentProgressPayload }
    | { kind: 'attachment-sent'; payload: { uid: string } }
    | { kind: 'attachment-ready'; payload: AttachmentReadyPayload }
    | { kind: 'attachment-failed'; payload: AttachmentFailedPayload }
    | { kind: 'disconnected'; payload: { reason: string } }
  );

export type UpdateStatusKind =
  | 'checking'
  | 'none'
  | 'available'
  | 'downloading'
  | 'installing'
  | 'error';

export interface UpdateStatus {
  kind: UpdateStatusKind;
  version: string | null;
  currentVersion: string | null;
  notes: string | null;
  progress: number | null;
  message: string | null;
}
