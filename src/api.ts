import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { openUrl as openExternalUrl } from '@tauri-apps/plugin-opener';
import type {
  CreateRoomParams,
  CreateRoomResult,
  JoinRoomParams,
  JoinRoomResult,
  LinkPreviewMeta,
  OverKind,
  SessionEvent,
  SessionRestore,
  SessionSnapshot,
  UpdateStatus,
} from './types';

export const createRoom = (params: CreateRoomParams) =>
  invoke<CreateRoomResult>('create_room', { params });
export const joinRoom = (params: JoinRoomParams) =>
  invoke<JoinRoomResult>('join_room', { params });
export const getSnapshot = () => invoke<SessionSnapshot>('get_snapshot');
/** 升级重启后取出恢复上下文（issue #47）；没有或已失效时返回 null */
export const takeSessionRestore = () => invoke<SessionRestore | null>('take_session_restore');

export const disconnect = (sessionId: number, reason = '本地主动断开') =>
  invoke<void>('disconnect', { sessionId, reason });
export const sendMessage = (sessionId: number, uid: string, content: string, replyTo?: string) =>
  invoke<void>('send_message', { sessionId, uid, content, replyTo: replyTo ?? null });
export const sendImage = (
  sessionId: number,
  uid: string,
  mime: string,
  width: number,
  height: number,
  bytes: Uint8Array,
) =>
  invoke<void>('send_image', bytes, {
    headers: {
      'x-session-id': String(sessionId),
      'x-uid': uid,
      'x-mime': mime,
      'x-width': String(width),
      'x-height': String(height),
    },
  });
export const cancelImage = (sessionId: number, uid: string) =>
  invoke<void>('cancel_image', { sessionId, uid });
export interface PickedFile {
  path: string;
  name: string;
  size: number;
}
/** 系统对话框选择文件；取消时返回 null */
export const pickFile = () => invoke<PickedFile | null>('pick_file');
/** 读取所选图片的内容（不超过单条附件上限的 PNG/JPEG/GIF/WebP） */
export const readImageFile = (path: string) => invoke<ArrayBuffer>('read_image_file', { path });
/** 内容由 Rust 侧按分片读盘发送，前端只传路径 */
export const sendFile = (sessionId: number, uid: string, mime: string, name: string, path: string) =>
  invoke<void>('send_file', { sessionId, uid, mime, name, path });
/** 保存已接收的文件；取消保存时返回 null，成功返回保存路径 */
export const saveFile = (sessionId: number, attachmentId: string, fileName: string) =>
  invoke<string | null>('save_file', { sessionId, attachmentId, fileName });
export const getAttachment = (sessionId: number, attachmentId: string) =>
  invoke<ArrayBuffer>('get_attachment', { sessionId, attachmentId });
export const openImagePreview = (bytes: Uint8Array, uid?: string) =>
  invoke<void>('open_image_preview', bytes, uid ? { headers: { 'x-uid': uid } } : undefined);
export const sendReaction = (sessionId: number, uid: string, reaction: string) =>
  invoke<void>('send_reaction', { sessionId, uid, reaction });
/** `force`：对端能力未知时由用户确认后强制发送 */
export const recallMessage = (sessionId: number, uid: string, force = false) =>
  invoke<void>('recall_message', { sessionId, uid, force });
export const rekeyNow = (sessionId: number) =>
  invoke<void>('rekey_now', { sessionId });
export const sendOver = (sessionId: number, kind: OverKind) =>
  invoke<void>('send_over', { sessionId, kind });
/** 通知对端本端输入状态，issue #25 */
export const sendTyping = (sessionId: number, active: boolean) =>
  invoke<void>('send_typing', { sessionId, active });
/** 通知对端本端窗口是否在前台 */
export const sendPresence = (sessionId: number, focused: boolean) =>
  invoke<void>('send_presence', { sessionId, focused });
/** 发送送达 / 解读中 / 已读回执，载荷只含消息 uid，issue #25 */
export const sendReceipt = (sessionId: number, kind: 'delivered' | 'reading' | 'read', uids: string[]) =>
  invoke<void>('send_receipt', { sessionId, kind, uids });
/** 开关本端回执，issue #25 */
export const setReceiptsEnabled = (sessionId: number, enabled: boolean) =>
  invoke<void>('set_receipts_enabled', { sessionId, enabled });

export const onSessionEvent = (handler: (event: SessionEvent) => void) =>
  listen<SessionEvent>('session-event', (event) => handler(event.payload));

/** 本机抓取网页的 Open Graph 标签；非网页、超时或超过大小限制时抛错 */
export const fetchLinkPreview = (url: string) =>
  invoke<LinkPreviewMeta>('fetch_link_preview', { url });
/** 下载预览图字节，由前端转成对象地址展示 */
export const fetchLinkPreviewImage = (url: string) =>
  invoke<ArrayBuffer>('fetch_link_preview_image', { url });
/** 在系统浏览器中打开链接（只应传入 http / https 地址） */
export const openExternalLink = (url: string) => openExternalUrl(url);

export const checkUpdate = (manual: boolean) => invoke<void>('check_update', { manual });
export const installUpdate = () => invoke<void>('install_update');
export const onUpdateStatus = (handler: (status: UpdateStatus) => void) =>
  listen<UpdateStatus>('update-status', (event) => handler(event.payload));
