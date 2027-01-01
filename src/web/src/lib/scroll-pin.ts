// 对话主视口与思考块内部滚动共用的贴底状态机

export const CHAT_BOTTOM_PIN_THRESHOLD_PX = 90;
export const THINKING_BOTTOM_PIN_THRESHOLD_PX = 24;

export interface ScrollMetrics {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}

export interface ScrollPinState {
  pinned: boolean;
  lastScrollTop: number;
}

export function createScrollPinState(pinned = true, lastScrollTop = 0): ScrollPinState {
  return { pinned, lastScrollTop };
}

export function isNearBottom(metrics: ScrollMetrics, thresholdPx: number): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <= thresholdPx;
}

/**
 * 依据当前滚动位置与上次位置更新贴底状态：
 * - 距底部 <= thresholdPx → 恢复贴底
 * - 主动向上滚动且离开底部（忽略 <= 1px 亚像素抖动）→ 立即解除贴底
 * - 非底部且未上滑（如 smooth 滚动中间帧或内容二次增高）→ 保持原状态，避免程序滚动误判
 */
export function resolvePinStateOnScroll(
  prev: ScrollPinState,
  metrics: ScrollMetrics,
  thresholdPx: number,
): ScrollPinState {
  if (isNearBottom(metrics, thresholdPx)) {
    return { pinned: true, lastScrollTop: metrics.scrollTop };
  }
  const scrolledUp = metrics.scrollTop < prev.lastScrollTop - 1;
  if (scrolledUp) {
    return { pinned: false, lastScrollTop: metrics.scrollTop };
  }
  return { pinned: prev.pinned, lastScrollTop: metrics.scrollTop };
}
