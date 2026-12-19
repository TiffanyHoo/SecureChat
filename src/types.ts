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

export interface SessionSnapshot {
  sessionId: number | null;
  seq: number;
  state: ConnectionState;
  status: string;
  peerName: string;
  peerSupportsRecall: boolean;
  peerRecallUnknown: boolean;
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
    | { kind: 'peer-name'; payload: { name: string; supportsRecall: boolean; recallUnknown?: boolean; supportsFile?: boolean } }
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
