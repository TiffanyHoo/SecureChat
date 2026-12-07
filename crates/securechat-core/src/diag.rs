//! 诊断事件出口。只用于记录异常和会话生命周期，供桌面端写入日志文件。
//!
//! 这里的事件会落到用户磁盘，所以埋点时只允许传入静态描述和数值/枚举字段：
//! 不得传入消息内容、昵称、房间码、PSK、附件数据等任何可能泄露会话内容的值。

use std::fmt;
use std::sync::{Arc, RwLock};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DiagLevel {
    Info,
    Warn,
    Error,
}

impl DiagLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Info => "INFO",
            Self::Warn => "WARN",
            Self::Error => "ERROR",
        }
    }
}

impl fmt::Display for DiagLevel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// 接收诊断事件的回调：参数依次为级别、事件名、描述。
pub type DiagSink = Arc<dyn Fn(DiagLevel, &str, &str) + Send + Sync>;

static SINK: RwLock<Option<DiagSink>> = RwLock::new(None);

/// 安装进程级诊断回调；未安装时所有诊断事件都被丢弃。
pub fn set_sink(sink: DiagSink) {
    *SINK.write().unwrap_or_else(|error| error.into_inner()) = Some(sink);
}

/// 记录一条诊断事件；未安装回调时事件被丢弃。
pub fn emit(level: DiagLevel, event: &str, message: impl AsRef<str>) {
    let sink = SINK.read().unwrap_or_else(|error| error.into_inner());
    if let Some(sink) = sink.as_ref() {
        sink(level, event, message.as_ref());
    }
}
