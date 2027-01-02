// Web 聊天输入态打字礼让（Typing Yield）轻量节流上报器（独立于 useChat / ChatComposer）
export const DEFAULT_TYPING_HEARTBEAT_INTERVAL_MS = 5_000;
export const DEFAULT_TYPING_IDLE_STOP_MS = 5_000;
export const DEFAULT_TYPING_TTL_MS = 15_000;

export interface TypingYieldControllerOptions {
  send: (typing: boolean, ttlMs: number) => void;
  heartbeatIntervalMs?: number;
  idleStopMs?: number;
  ttlMs?: number;
  now?: () => number;
}

export interface TypingYieldController {
  onInput: (hasText: boolean) => void;
  onStop: () => void;
  isTyping: () => boolean;
  dispose: () => void;
}

export function createTypingYieldController(
  opts: TypingYieldControllerOptions,
): TypingYieldController {
  const heartbeatIntervalMs = opts.heartbeatIntervalMs ?? DEFAULT_TYPING_HEARTBEAT_INTERVAL_MS;
  const idleStopMs = opts.idleStopMs ?? DEFAULT_TYPING_IDLE_STOP_MS;
  const ttlMs = opts.ttlMs ?? DEFAULT_TYPING_TTL_MS;
  const now = opts.now ?? (() => Date.now());

  let active = false;
  let lastSentAt = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const clearIdleTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const stop = () => {
    clearIdleTimer();
    if (!active) return;
    active = false;
    lastSentAt = 0;
    opts.send(false, ttlMs);
  };

  const scheduleIdleStop = () => {
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!active) return;
      active = false;
      lastSentAt = 0;
      opts.send(false, ttlMs);
    }, idleStopMs);
  };

  return {
    onInput(hasText: boolean) {
      if (!hasText) {
        stop();
        return;
      }
      const ts = now();
      if (!active || ts - lastSentAt >= heartbeatIntervalMs) {
        active = true;
        lastSentAt = ts;
        opts.send(true, ttlMs);
      }
      scheduleIdleStop();
    },
    onStop: stop,
    isTyping: () => active,
    dispose() {
      stop();
    },
  };
}
