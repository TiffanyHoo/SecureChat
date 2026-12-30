# SChat — Tauri 端到端加密聊天桌面应用设计

## 概述

SChat 用于两台机器之间的秘密通话。Tauri 版采用 **React + TypeScript** 界面、**Tauri 2** 桌面壳和独立 **Rust Core**。线路协议为 **v2**，不兼容 v1 客户端；v1 对端会在 Hello 阶段被拒绝。

- **传输**：TCP 直连全双工；创建方监听，加入方通过房间码连接。
- **加密**：P-256 ECDH 临时密钥 + PSK 认证 + HKDF-SHA256 + AES-256-GCM，并定期轮换密钥。
- **界面**：聊天窗口只显示解密后的明文；消息、口令和密钥均不持久化。
- **桌面集成**：关窗隐藏到托盘，后台消息通过系统通知、任务栏提醒、标题未读计数和提示音告知用户。
- **进程边界**：`crates/securechat-core` 不依赖 Tauri；`src-tauri` 通过 commands/events 桥接 React；Rust 与 React 均为单应用内组件，无 .NET Sidecar。

## 协议与安全设计

### 帧格式

线路帧采用大端序：

```text
[4B total_len][1B type][4B epoch][payload]
```

- 头部 9 字节，`total_len` 包含头部；载荷上限 1 MiB。
- reader 必须完整读取头部和载荷，正确处理 TCP 半包与粘包。
- 帧类型：`1=Hello`、`2=Confirm`、`3=Data`、`4=Profile`、`5=Rekey`、`6=Ping`、`7=Bye`、`8=RekeyRequest`、`9=Over`、`10=Reaction`、`11=AttachmentMeta`、`12=AttachmentChunk`、`13=AttachmentAbort`、`14=Recall`、`15=Receipt`、`16=Typing`、`17=Presence`。
- Data、Profile、Ping、Rekey、RekeyRequest、Over、Reaction、Recall、Receipt、Typing、Presence 和三种 Attachment 帧在建立会话后使用对应纪元密钥保护；Hello/Confirm 用于握手，Bye 用于尽力通知断开。
- 协议版本为 2；Hello 的版本字节和 HKDF info（`SecureChat/v2/epoch{n}`）一起切换，不兼容 v1。

### 房间码

```text
"SC1-" + Base64Url(
  ver(1B)=1 | ipLen(1B) | ip(4/16B) |
  port(2B BE) | rotation(2B BE) | psk(32B)
)
```

- PSK 由 CSPRNG 生成 32 字节，杜绝人工弱口令。
- 解析严格校验版本、精确长度、IPv4/IPv6 地址、端口 1–65535 和周期 1–720 分钟；容忍前后空白与大小写前缀。
- Core 握手接收的 PSK 是 **43 字符 Base64Url 文本**。HKDF 使用该文本的 UTF-8 字节，不是解码后的 32 字节。
- 房间码包含全部连接秘密，必须经可信渠道传递。
- 本机候选地址排除回环和链路本地 IPv4，私网优先；没有可用地址时回退到 `127.0.0.1`。

### 握手

```text
A（连接方）                                      B（监听方）
  │ Hello: ver(1B) ‖ pubLen(2B) ‖ pubA(SPKI) ‖ nonceA(16B) │
  │──────────────────────────────────────────────────────────▶│
  │◀──────────────────────── Hello(pubB, nonceB)──────────────│
  Z = ECDH(ephA, ephB)
  transcript = SHA256(pubA ‖ nonceA ‖ pubB ‖ nonceB)
  HKDF-SHA256(
    ikm = Z ‖ UTF8(pskText),
    salt = transcript,
    info = "SecureChat/v2/epoch0",
    length = 96
  )
  │ Confirm: mac(32B) ‖ tiebreak(8B)                         │
  │──────────────────────────────────────────────────────────▶│
  │◀──────────────────── Confirm（对向同理）─────────────────│
  ▼ 进入加密会话，发送加密 Profile
```

- 临时公钥使用 P-256 SPKI DER；ECDH 使用原始共享秘密。
- 96 字节 OKM 依次划分为 `keyA2B`、`keyB2A`、`confirmKey`，各 32 字节。
- 每方向 nonce 基值分别为 `HMAC(confirmKey, "nonce-base-a"/"nonce-base-b")` 的前 8 字节。
- Confirm MAC = `HMAC(confirmKey, transcript ‖ role)`，role 为 1（A）或 2（B），并恒时校验。
- PSK 错误或中间人无法生成有效 Confirm；握手整体 10 秒超时。
- 双方各生成 8 字节 tiebreak，用于 Rekey 碰撞仲裁。
- 显示名只在握手完成后通过加密 Profile JSON `{name: "...", features?: [...]}` 传输，`features` 为能力声明（如 `recall`、`receipt`、`typing`、`presence`）。

### 消息加密

- A 为连接方，B 为监听方；两个方向使用独立密钥与 nonce 基值。
- 密文载荷：`[4B counter][ciphertext][16B GCM tag]`。
- nonce：`8B nonceBase ‖ 4B counter(BE)`；计数器每个纪元从 1 开始。
- AAD：`type(1B) ‖ epoch(4B) ‖ counter(4B) ‖ plainLen(4B)`，共 13 字节。
- 接收端按 epoch 保存最后接收计数器，要求严格递增；重复、乱序或篡改都会关闭连接。
- 密钥指纹为 `SHA256(keyA2B ‖ keyB2A)` 前 8 字节的小写十六进制，供双方人工比对。
- 加密 JSON 字段保持：聊天 `{uid, content, replyTo?}`（`replyTo` 为被回复消息的 uid，仅引用回复时携带，只传标识不传原文；旧版本会忽略该字段，新版本收到无该字段的消息时按普通消息处理）、显示名 `{name: "..."}`、OVER `{kind: "..."}`、回应 `{uid, reaction}`。
- 图片消息不使用 Data 文本帧，而是 `AttachmentMeta` 创建消息、`AttachmentChunk` 传输分片、`AttachmentAbort` 终止；`uid` 同时作为传输 ID。
- 单图上限 20 MiB，分片 64 KiB，最多 320 片；分片载荷为 `[1B uidLen][uid][4B index BE][data]`，整帧最大约 65,634 字节，仍低于 1 MiB。
- 接收端增量拼接、校验每片长度与序号、首片嗅探图片魔数并以嗅探结果修正 MIME、完成时校验整图 SHA-256；附件层错误只终止当前传输，不关闭会话。发送端也以文件魔数而不是扩展名决定 MIME，避免“改扩展名的图片”失败。
- 图片只保存在内存：Rust 侧重组缓冲和桥接层临时存储，前端使用 Blob URL；会话结束、OVER 完成或断开时全部释放，不写磁盘。
- 图片预览使用独立 Webview 窗口（label `image-preview`，加载 `preview.html`）：主窗口按需从 Blob 读取字节并调用 `open_image_preview` 交给 Rust 的单槽内存存储，预览页通过 `get_preview_image` 取回字节后自建 Blob URL。同一时间只保留一个预览窗口，再次预览时复用并通知切换；窗口关闭、会话结束、主窗口隐藏到托盘或应用退出时关闭窗口并清空字节。预览窗口不订阅会话事件，只接收单张图片数据。

### 密钥轮换（Rekey）

- 默认 10 分钟，允许 1–720 分钟；支持手动和自动轮换，单次轮换 10 秒超时。
- tiebreak 字节序较低方为 driver：只有 driver 能主动发送 RekeyHello，高方发送空载荷 RekeyRequest 请求 driver 发起。
- 高方收到 driver Hello 后，用旧纪元密钥回发自己的 Hello，再切换到新纪元；driver 收到响应后切换并发送新纪元 Ping 回执。
- 双方同时操作时按同一角色规则收敛，迟到旧纪元的重复 Rekey 被忽略。
- 新 transcript：

```text
SHA256(oldTranscript ‖ pubLow ‖ nonceLow ‖ pubHigh ‖ nonceHigh)
```

- 新 HKDF info 为 `SecureChat/v2/epoch{n}`；双向密钥、nonce 基值和计数器随纪元更新。
- 图片传输期间换钥正常进行；发送端在换钥进行中暂停发送新分片，换钥完成后继续，接收端按当前/上一纪元解密在途分片。
- 切换时保留上一接收纪元一轮，允许轮换边界处的在途旧帧解密。
- 发送顺序、密钥切换和计数器由同一 Actor 串行化；不得持锁跨网络 `await`。
- Ping 每 25 秒按需发送，90 秒没有任何收包判定连接死亡；断开时尽力发送 Bye。

### OVER 协商

OVER 使用加密帧类型 9，载荷 `{kind}` 支持：

- `request`：请求结束；本方进入等待，对端显示确认卡片。
- `accept`：接受结束；双方展示短暂告别后清空消息并断开。
- `reject`：拒绝结束，双方继续聊天。
- `cancel`：撤回请求，对端移除确认卡片。

双方同时发出 request 时视为共同接受，各自回应 accept 并结束。重复结束流程必须幂等，断开后旧会话事件不得影响新会话。

### 消息撤回

消息撤回使用加密帧类型 14，载荷 `{uid}`，由当前纪元密钥保护：

- 仅允许撤回自己发送的消息；接收端校验 `uid` 是否来自对端发送的文本、图片或文件消息，非对端消息的撤回帧静默忽略，重复撤回不再触发事件。
- 撤回后消息内容、引用、回应和附件数据从消息状态中移除，原位替换为系统提示（“你撤回了一条消息” / “对方撤回了一条消息”），不破坏消息顺序；其它消息对它的引用显示“引用内容不可用”。
- 图片被撤回时同步释放 Blob URL、Rust 待取附件字节；若该图片正在独立预览窗口中展示则立即关闭预览。
- 兼容性：旧版客户端未识别帧类型 14，会按非法帧中止连接。因此新版在 Profile 中附带能力声明 `features: ["recall"]`（旧版忽略该字段）与版本号 `appVersion`（1.9.1 及之前的版本不发送）。对端撤回能力分三种情况：已声明能力，或未声明但版本不低于 1.9.0，为支持；未声明且版本低于 1.9.0 为不支持，撤回入口置灰，核心库直接拒绝发送撤回帧；未声明且无版本号时无法区分 1.9.0 与更早版本，按未知处理，需用户确认后强制发送，本次会话内不再重复询问。新增帧类型时同样必须先在 `features` 中声明能力。

### 消息状态与输入状态

消息状态与输入状态均为可关闭的可选功能，依赖 Profile 中的 `receipt` / `typing` 能力声明；对端未声明时本端不发送帧类型 15 / 16，避免旧版客户端按非法帧中止会话。

- 本端文本消息状态依次为“发送中 → 已发送 → 已送达 → 已读”，只向前推进；状态帧只含消息标识，不含任何消息正文。
- 送达回执由 Rust 侧在收到文本消息后立即回复，与窗口是否在前台无关；已读回执由前端在窗口可见且获得焦点时发出，回执发送失败不影响消息展示。
- 接收端只接受本端发送过的消息标识，其它标识静默忽略；撤回或断开后清空本端的标识集合，旧会话的回执不影响新会话。
- 输入状态：输入非空内容时最多每 3 秒通知一次“正在输入”；清空输入框、发送消息、窗口失焦或断开时通知停止。对端展示“对方正在输入…”，收到对端消息、断开或 5 秒无后续帧时消失；Rust 侧对“开始输入”帧限频为每秒一次，“停止输入”帧始终生效。
- 两项功能可在界面“设置”中分别关闭，偏好只保存在本机；关闭回执后本端不发送回执，也不再展示自己消息的状态。

### 窗口焦点状态

- 依赖 Profile 中的 `presence` 能力声明；对端未声明时本端不发送帧类型 17，避免旧版客户端按非法帧中止会话。
- 本端窗口获得或失去焦点（含隐藏到托盘）时发送 `{"focused": true|false}`，会话建立或得知对端支持能力后立即同步一次当前状态；帧只含焦点状态，不含任何内容。
- 对端的顶部状态灯据此显示：对端窗口在前台时亮绿色并有水波涟漪，失焦时暗绿色静止；对端未声明能力或尚未收到焦点帧时显示亮绿色静止。断开后状态清空，不影响下一次会话。

## Tauri 桥接与桌面生命周期

- Commands：枚举 IP、创建/加入房间、断开、发送消息、立即换钥、OVER 操作、获取快照，以及独立图片预览窗口的打开/取图/关闭。
- 创建房间在监听绑定成功后立即返回 `{sessionId, roomCode}`，accept/握手在后台继续，保证等待期间能复制房间码和取消。
- 统一 `session-event` 携带 `sessionId`、单调 `seq`、`kind` 和 `payload`；React reducer 丢弃旧会话与重复/乱序事件，快照用于补齐订阅前状态。
- 事件覆盖状态、消息、对端昵称、密钥轮换、OVER 和断开；断开只发送一次并作为终止事件。
- 关闭窗口只隐藏，Tokio 连接和计时器继续运行；托盘双击或菜单恢复窗口，只有托盘“退出”才真正结束。
- 后台收到消息时，系统通知只显示发送者与条数，不包含消息正文；同时更新未读标题、请求任务栏 attention 并播放提示音，回前台清零。系统通知按批次合并：合并窗口内到达的多条消息只弹一条（“{sender} 发来 N 条消息”），两条通知之间至少间隔 3 秒；窗口恢复或获得焦点时丢弃尚未弹出的通知，退出前同样丢弃，退出的断开流程限时 1.5 秒。
- 托盘菜单提供“显示 SChat”“检查更新”“打开日志目录”“导出诊断包”“退出”。“导出诊断包”把版本、平台和日志文件合并为一个文本文件，保存位置由用户选择。
- 明文清理：图片只保存在内存，Rust 暂存与前端 Blob URL 在会话结束、OVER 完成或断开时释放；被撤回或被淘汰的暂存图片在释放前覆写，未完成传输的图片缓冲在移除前覆写。
- 真正退出时取消连接与后台任务并清理密钥。日志不得记录房间码、PSK、消息明文或密钥。
- 未实现项（仅评估）：失焦时界面模糊与截图防护会降低可用性且无法阻止系统级截图，暂不提供；剪贴板不自动清空，避免破坏用户的剪贴板内容。

> 界面结构、交互约定与动效设计语言见 [ux.md](./ux.md)。

## 项目结构

```text
SecureChat/
├─ Cargo.toml                         # Rust workspace
├─ crates/securechat-core/
│  ├─ src/protocol/                   # frame、room_code、payload
│  ├─ src/crypto/                     # handshake、session
│  └─ src/connection/                 # actor、rekey、事件与配置
├─ src-tauri/
│  ├─ src/                            # commands、事件桥、桌面集成
│  ├─ capabilities/                   # 最小权限声明
│  └─ icons/                          # 复用应用图标
├─ src/                               # React + TypeScript
│  ├─ components/                     # 连接区、聊天列表与 OVER 卡片
│  ├─ hooks/                          # 会话订阅与操作
│  ├─ store.ts                        # sessionId/seq 事件 reducer
│  └─ api.ts、types.ts、App.tsx
└─ .github/workflows/release.yml      # Windows 测试、构建与发布
```

## 验证要求

1. `cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace`。
2. `pnpm test` 与 `pnpm build`。
3. 两个 Rust 实例验证聊天、图片发送/接收、自动/手动/同时 Rekey、OVER、异常断开和防重放。
4. 图片专项验证：20 MiB 边界、超限拒绝、分片取消、断线清理、会话结束内存释放，以及 Blob 图片显示。
5. `pnpm tauri build` 构建 Windows NSIS 安装包并安装验证，确认托盘、后台通知、取消监听和窗口最小尺寸。

## 部署与边界

- Windows 发布产物为 NSIS 安装包（`target/release/bundle/nsis/SChat_<version>_x64-setup.exe`）；不需要 .NET 或 Rust 运行时，安装时自动处理 WebView2 Runtime。
- 不保存历史消息，不做定长填充或流量分析防护，不提供账号、中继、多会话和 NAT 穿透。
- 点对点直连跨公网使用时，端口映射、防火墙和对方可达地址由用户负责。
