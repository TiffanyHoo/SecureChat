// 共享动效预设（轻盈灵动风格）：统一全应用的弹性手感，避免各组件自定参数漂移
import type { Transition } from 'motion/react';

/** 气泡/卡片/视图入场：一次可感知的小回弹 */
export const springEnter: Transition = {
  type: 'spring',
  stiffness: 380,
  damping: 20,
  mass: 1,
};

/** 小元素 pop（回应 chips、数字跳动）：更脆、更轻快的 spring */
export const springPop: Transition = {
  type: 'spring',
  stiffness: 700,
  damping: 18,
};

/** 表情单次跳动：放大后回落，pill 外框不参与缩放 */
export const emojiPulse: Transition = {
  duration: 0.34,
  ease: 'easeInOut',
};

export const emojiMaxScale = 2.5;

/** 回应 chip 取消：下滑淡出，短促干净，不回弹 */
export const chipExit: Transition = {
  duration: 0.15,
  ease: 'easeOut',
};

/** 对端在前台的状态灯：水波——一圈涟漪从灯边缘由粗变细向外散开并淡出，停顿片刻后重复 */
export const statusRipple = {
  transition: {
    duration: 2,
    ease: [0.2, 0.6, 0.3, 1],
    repeat: Infinity,
    // 扩散段 / 停顿段的时间位置
    times: [0, 0.55, 1],
  } as Transition,
  /** 涟漪环相对状态灯的放大倍数；停顿期间保持在外圈且不可见 */
  scale: [1, 3, 3],
  opacity: [0.6, 0, 0],
  /** 涟漪环边框由粗变细 */
  borderWidth: ['1.8px', '1px', '1px'],
};

/** 状态呼吸脉冲（等待/OVER 已发出）：柔和循环 */
export const breathPulse: Transition = {
  duration: 1.4,
  ease: 'easeInOut',
  repeat: Infinity,
};

/** 发送消息：气泡从输入框飞入消息列表并落位 */
export const sendTransferMotion = {
  durationMs: 420,
  bezier: [0.22, 1, 0.36, 1],
  arcY: 24,
  startScale: 0.9,
  tilt: 4,
  popScale: 1.04,
  popDurationMs: 220,
  /** 飞行途中逐字加密的时间窗（按线性时间计，占飞行时长的比例）：字符自左向右翻滚并落定为密文 */
  encryptFrom: 0.3,
  encryptTo: 0.9,
} as const;
