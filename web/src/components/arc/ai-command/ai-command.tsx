"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Bot, Check, CircleAlert, CornerDownLeft, MessageSquare, RotateCcw, Search } from "lucide-react";
import { Button } from "../button/button";
import { CopyButton } from "../copy-button/copy-button";
import { Kbd } from "../kbd/kbd";
import { TextShimmer } from "../text-shimmer/text-shimmer";
import { motionTokens } from "../lib/motion-tokens";
import type { AiCommandAction, AiCommandAsk, AiCommandItem, AiCommandMode, AiCommandSource } from "./ai-command-types";
import styles from "./ai-command.module.css";

export type { AiCommandAction, AiCommandAnswer, AiCommandAsk, AiCommandAskHelpers, AiCommandItem, AiCommandMode, AiCommandSource } from "./ai-command-types";

export interface AiCommandProps {
  items: readonly AiCommandItem[];
  onSelect?: (item: AiCommandItem) => void;
  onAsk?: AiCommandAsk;
  onAction?: (action: AiCommandAction, result: string) => void;
  onSourceSelect?: (source: AiCommandSource) => void;
  suggestedQuestions?: readonly string[];
  model?: { name: string; mark?: ReactNode };
  defaultMode?: AiCommandMode;
  defaultQuery?: string;
  onModeChange?: (mode: AiCommandMode) => void;
  onClose?: () => void;
  placeholder?: { search?: string; ask?: string };
  thinkingLabel?: string;
  hotkey?: boolean;
  height?: number;
  elevated?: boolean;
  autoFocus?: boolean;
  className?: string;
  style?: CSSProperties;
  "aria-label"?: string;
}

type AskStatus = "idle" | "thinking" | "streaming" | "done" | "error";
type AnswerState = { status: AskStatus; question: string; sources: readonly AiCommandSource[]; actions: readonly AiCommandAction[]; text?: string; error?: string; elapsed?: number };
type ActionState = { status: "running" | "done" | "error"; label: string };
type Entry =
  | { kind: "item"; key: string; item: AiCommandItem }
  | { kind: "ask"; key: string; question: string }
  | { kind: "question"; key: string; question: string }
  | { kind: "action"; key: string; action: AiCommandAction };
type Group = { heading?: string; entries: Entry[] };
type View = "search" | "prompt" | "answer";

const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(" ");
const idle: AnswerState = { status: "idle", question: "", sources: [], actions: [] };
const QUESTION = /^(为什么|怎么|如何|什么|哪些|哪个|谁|何时|几|有没有|能不能|是否|总结|整理|分析|看看|查|帮我|why|how|what|who|when|where|which|can|could|does|do|is|are|should|summarize|explain|list|find)\b/i;
export const isQuestion = (query: string) => { const q = query.trim(); return q.endsWith("?") || q.endsWith("？") || QUESTION.test(q); };

const CHUNK_WORDS = [4, 6, 3, 5, 7, 4, 5, 3, 6];
const TICK = 34;
const ease = [...motionTokens.ease.standard] as [number, number, number, number];
const formatSeconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

function score(item: AiCommandItem, words: string[]) {
  const label = item.label.toLowerCase();
  const extra = `${item.meta ?? ""} ${item.group ?? ""} ${(item.keywords ?? []).join(" ")}`.toLowerCase();
  let total = 0;
  for (const word of words) {
    if (label.startsWith(word)) total += 4;
    else if (label.split(/[\s/#-]+/).some(part => part.startsWith(word))) total += 3;
    else if (label.includes(word)) total += 2;
    else if (extra.includes(word)) total += 1;
    else return 0;
  }
  return total;
}

function groupBy(items: readonly AiCommandItem[]) {
  const groups: Group[] = [];
  for (const item of items) {
    const heading = item.group ?? "结果";
    const group = groups.find(g => g.heading === heading) ?? groups[groups.push({ heading, entries: [] }) - 1]!;
    group.entries.push({ kind: "item", key: `item:${item.id}`, item });
  }
  return groups;
}

function nextChunk(rest: string, words: number, final: boolean) {
  let end = 0;
  for (let count = 0; count < words && end < rest.length; count++) {
    const ch = rest[end]!;
    if (/[\u4e00-\u9fff]/.test(ch)) {
      end += 1;
      continue;
    }
    const match = /^\s*\S+/.exec(rest.slice(end));
    if (!match) break;
    const stop = end + match[0].length;
    if (!final && stop === rest.length) break;
    end = stop;
  }
  if (final && end === 0) return rest;
  return rest.slice(0, end);
}

const plainAnswer = (text: string, sources: readonly AiCommandSource[]) => {
  if (!sources.length) return text;
  return `${text}\n\n来源\n${sources.map((s, i) => `[${i + 1}] ${s.description ?? s.title}${s.href ? ` ${s.href}` : ""}`).join("\n")}`;
};

function Spinner() {
  return <svg className={styles.spinner} width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <circle cx="8" cy="8" r="6" stroke="currentColor" strokeOpacity=".22" strokeWidth="1.75" />
    <path d="M8 2a6 6 0 0 1 6 6" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
  </svg>;
}

function DrawnCheck({ reduced, size = 16 }: { reduced: boolean; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <motion.path d="M3.25 8.5 6.5 11.75 12.75 4.75" initial={reduced ? false : { pathLength: 0 }} animate={{ pathLength: 1 }} transition={{ duration: motionTokens.duration.standard, ease, delay: .03 }} />
  </svg>;
}

function Swap({ id, children, className, reduced }: { id: string; children: ReactNode; className?: string; reduced: boolean }) {
  return <span className={cx(styles.swap, className)}>
    <AnimatePresence initial={false} mode="popLayout">
      <motion.span key={id} className={styles.swapItem}
        initial={{ opacity: 0, y: reduced ? 0 : 2 }} animate={{ opacity: 1, y: 0, transition: { duration: motionTokens.duration.fast, ease } }}
        exit={{ opacity: 0, y: reduced ? 0 : -2, transition: { duration: motionTokens.duration.instant, ease } }}>{children}</motion.span>
    </AnimatePresence>
  </span>;
}

function useHighlight(activeKey: string | undefined, layoutKey: string, keyboard: { current: boolean }) {
  const list = useRef<HTMLDivElement>(null);
  const highlight = useRef<HTMLDivElement>(null);
  const last = useRef("");
  useLayoutEffect(() => {
    const box = list.current, bar = highlight.current;
    if (!box || !bar) return;
    const row = activeKey ? box.querySelector<HTMLElement>(`[data-key="${CSS.escape(activeKey)}"]`) : null;
    if (!row) { bar.style.opacity = "0"; last.current = ""; return; }
    const jump = keyboard.current || last.current !== layoutKey || bar.style.opacity !== "1";
    last.current = layoutKey;
    if (jump) bar.style.transition = "none";
    bar.style.transform = `translateY(${row.offsetTop}px)`;
    bar.style.height = `${row.offsetHeight}px`;
    bar.style.opacity = "1";
    if (jump) { void bar.offsetHeight; bar.style.transition = ""; }
  });
  return { list, highlight };
}

function revealRow(root: HTMLElement | null, key: string | undefined) {
  if (!root || !key) return;
  const row = root.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`);
  const view = row?.closest<HTMLElement>("[data-view]");
  if (!row || !view) return;
  const r = row.getBoundingClientRect(), v = view.getBoundingClientRect(), pad = 8, head = 28;
  if (r.top < v.top + pad + head) view.scrollTop -= v.top + pad + head - r.top;
  else if (r.bottom > v.bottom - pad) view.scrollTop += r.bottom - v.bottom + pad;
}

interface RowProps {
  id: string;
  entryKey: string;
  active: boolean;
  icon: ReactNode;
  label: ReactNode;
  meta?: ReactNode;
  end?: ReactNode;
  status?: string;
  onHover: () => void;
  onChoose: () => void;
}

function Row({ id, entryKey, active, icon, label, meta, end, status, onHover, onChoose }: RowProps) {
  return <div id={id} role="option" aria-selected={active} data-key={entryKey} data-active={active ? "" : undefined} data-status={status} className={styles.row}
    onPointerMove={active ? undefined : onHover} onPointerDown={event => event.preventDefault()} onClick={onChoose}>
    <span className={styles.icon} aria-hidden="true">{icon}</span>
    <span className={styles.label}>{label}</span>
    {meta ? <span className={styles.meta}>{meta}</span> : null}
    {end ? <span className={styles.end}>{end}</span> : null}
  </div>;
}

export function AiCommand({
  items,
  onSelect,
  onAsk,
  onAction,
  onSourceSelect,
  suggestedQuestions = [],
  model = { name: "Router", mark: <Bot size={15} strokeWidth={1.75} /> },
  defaultMode = "search",
  defaultQuery = "",
  onModeChange,
  onClose,
  placeholder,
  thinkingLabel = "Router 正在思考…",
  hotkey = false,
  height = 376,
  elevated = false,
  autoFocus = true,
  className,
  style,
  "aria-label": ariaLabel = "命令面板",
}: AiCommandProps) {
  const reduced = useReducedMotion() ?? false;
  const uid = useId();
  const [mode, setModeState] = useState<AiCommandMode>(defaultMode);
  const [query, setQuery] = useState(defaultQuery);
  const [active, setActive] = useState(0);
  const [answer, setAnswer] = useState<AnswerState>(idle);
  const [chunks, setChunks] = useState<string[]>([]);
  const [actionStates, setActionStates] = useState<Record<string, ActionState>>({});
  const [flash, setFlash] = useState<{ id: number; text: string } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [focusedSource, setFocusedSource] = useState<number | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const askAbort = useRef<AbortController | null>(null);
  const actionAborts = useRef(new Map<string, AbortController>());
  const target = useRef("");
  const revealed = useRef(0);
  const resolved = useRef(false);
  const pendingActions = useRef<readonly AiCommandAction[]>([]);
  const startedAt = useRef(0);
  const tick = useRef(0);
  const scrollIntent = useRef(false);
  const keyboardMove = useRef(false);
  const actionStatesRef = useRef(actionStates);
  useLayoutEffect(() => { actionStatesRef.current = actionStates; });

  useEffect(() => {
    if (!autoFocus) return;
    const frame = requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [autoFocus]);

  const setMode = useCallback((next: AiCommandMode) => {
    setModeState(prev => { if (prev !== next) onModeChange?.(next); return next; });
  }, [onModeChange]);

  const announce = useCallback((text: string) => setAnnouncement(prev => prev === text ? `${text}\u00A0` : text), []);

  const view: View = mode === "search" ? "search" : answer.status !== "idle" && query.trim() === answer.question ? "answer" : "prompt";
  const trimmed = query.trim();
  const questionLike = Boolean(onAsk) && (isQuestion(trimmed) || QUESTION.test(trimmed));

  const groups = useMemo<Group[]>(() => {
    if (view === "search") {
      if (!trimmed) {
        const anySuggested = items.some(item => item.suggested !== undefined);
        return groupBy(items.filter(item => anySuggested ? item.suggested : true));
      }
      const words = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
      const matches = items.map((item, index) => ({ item, index, score: score(item, words) })).filter(m => m.score > 0);
      const best = new Map<string, number>();
      matches.forEach(m => { const g = m.item.group ?? "结果"; best.set(g, Math.max(best.get(g) ?? 0, m.score)); });
      matches.sort((a, b) => (best.get(b.item.group ?? "结果")! - best.get(a.item.group ?? "结果")!) || b.score - a.score || a.index - b.index);
      const found = groupBy(matches.map(m => m.item));
      if (!onAsk) return found;
      const askGroup: Group = { heading: "问 Router", entries: [{ kind: "ask", key: "ask", question: trimmed }] };
      return questionLike || !found.length ? [askGroup, ...found] : [...found, askGroup];
    }
    if (view === "prompt") {
      const rest = suggestedQuestions.filter(q => q.toLowerCase() !== trimmed.toLowerCase());
      const ask: Group[] = trimmed ? [{ entries: [{ kind: "ask", key: "ask", question: trimmed }] }] : [];
      const suggestions: Group[] = rest.length ? [{ heading: "可以直接问", entries: rest.map(q => ({ kind: "question" as const, key: `q:${q}`, question: q })) }] : [];
      return [...ask, ...suggestions];
    }
    if (answer.status !== "done" || !answer.actions.length) return [];
    return [{ heading: "后续操作", entries: answer.actions.map(action => ({ kind: "action" as const, key: `action:${action.id}`, action })) }];
  }, [view, trimmed, questionLike, items, onAsk, suggestedQuestions, answer.status, answer.actions]);

  const entries = useMemo(() => groups.flatMap(g => g.entries), [groups]);
  const activeIndex = entries.length ? Math.min(active, entries.length - 1) : -1;
  const activeEntry = activeIndex >= 0 ? entries[activeIndex] : undefined;
  const optionId = (key: string) => `${uid}-${key.replace(/[^a-z0-9-]/gi, "_")}`;
  const listId = `${uid}-list`;
  const noResults = view === "search" && !!trimmed && !questionLike && (onAsk ? entries.length <= 1 : entries.length === 0);

  const flashTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const showFlash = useCallback((text: string) => {
    clearTimeout(flashTimer.current);
    setFlash({ id: Date.now(), text });
    flashTimer.current = setTimeout(() => setFlash(null), 2200);
  }, []);

  const abortActions = useCallback(() => {
    actionAborts.current.forEach(controller => controller.abort());
    actionAborts.current.clear();
  }, []);

  const ask = useCallback((raw: string) => {
    const question = raw.trim();
    if (!question || !onAsk) return;
    askAbort.current?.abort();
    abortActions();
    const controller = new AbortController();
    askAbort.current = controller;
    target.current = "";
    revealed.current = 0;
    resolved.current = false;
    pendingActions.current = [];
    startedAt.current = performance.now();
    tick.current = 0;
    setChunks([]);
    setActionStates({});
    setFocusedSource(null);
    setAnswer({ status: "thinking", question, sources: [], actions: [] });
    setQuery(question);
    setMode("ask");
    setActive(0);
    announce(`正在询问：${question}`);
    const helpers = {
      signal: controller.signal,
      append: (delta: string) => { if (!controller.signal.aborted) target.current += delta; },
      setSources: (sources: readonly AiCommandSource[]) => { if (!controller.signal.aborted) setAnswer(prev => ({ ...prev, sources })); },
    };
    Promise.resolve().then(() => onAsk(question, helpers)).then(result => {
      if (controller.signal.aborted) return;
      if (result?.text && result.text.length > target.current.length) target.current = result.text;
      if (result?.sources) setAnswer(prev => ({ ...prev, sources: result.sources! }));
      pendingActions.current = result?.actions ?? [];
      resolved.current = true;
    }, (error: unknown) => {
      if (controller.signal.aborted) return;
      const message = error instanceof Error && error.message ? error.message : "请求失败，请重试。";
      setAnswer(prev => ({ ...prev, status: "error", error: message }));
      announce(`询问失败：${message}`);
    });
  }, [onAsk, abortActions, announce, setMode]);

  const streaming = answer.status === "thinking" || answer.status === "streaming";
  useEffect(() => {
    if (!streaming) return;
    const timer = setInterval(() => {
      const rest = target.current.slice(revealed.current);
      if (rest) {
        const words = reduced ? 40 : CHUNK_WORDS[tick.current++ % CHUNK_WORDS.length]!;
        const chunk = nextChunk(rest, words, resolved.current);
        if (chunk) {
          revealed.current += chunk.length;
          setChunks(prev => [...prev, chunk]);
          setAnswer(prev => prev.status === "thinking" ? { ...prev, status: "streaming" } : prev);
          return;
        }
      }
      if (resolved.current && revealed.current >= target.current.length) {
        const elapsed = performance.now() - startedAt.current;
        const actions = pendingActions.current;
        const text = target.current;
        setAnswer(prev => ({ ...prev, status: "done", actions, elapsed, text }));
        setActive(0);
        announce(`回答完成。${target.current}`);
      }
    }, TICK);
    return () => clearInterval(timer);
  }, [streaming, reduced, announce]);

  const answerView = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useEffect(() => { if (answer.status === "thinking") follow.current = true; }, [answer.status]);
  useEffect(() => {
    const el = answerView.current;
    if (!el || !follow.current || answer.status !== "streaming") return;
    if (el.scrollHeight - el.clientHeight - el.scrollTop > 1) el.scrollTo({ top: el.scrollHeight, behavior: reduced ? "auto" : "smooth" });
  }, [chunks, answer.status, reduced]);

  const runAction = useCallback((action: AiCommandAction) => {
    const current = actionStatesRef.current[action.id];
    if (current && current.status !== "error") return;
    const controller = new AbortController();
    actionAborts.current.set(action.id, controller);
    setActionStates(prev => ({ ...prev, [action.id]: { status: "running", label: action.runningLabel ?? action.label } }));
    Promise.resolve().then(() => action.run?.(controller.signal)).then(result => {
      if (controller.signal.aborted) return;
      const label = (typeof result === "string" && result) || action.doneLabel || "已完成";
      setActionStates(prev => ({ ...prev, [action.id]: { status: "done", label } }));
      announce(label);
      onAction?.(action, label);
    }, () => {
      if (controller.signal.aborted) return;
      const label = action.errorLabel ?? `执行失败：${action.label}`;
      setActionStates(prev => ({ ...prev, [action.id]: { status: "error", label } }));
      announce(label);
    }).finally(() => { if (actionAborts.current.get(action.id) === controller) actionAborts.current.delete(action.id); });
  }, [announce, onAction]);

  const toAsk = useCallback(() => { if (!onAsk) return; setMode("ask"); setActive(0); }, [onAsk, setMode]);
  const toSearch = useCallback(() => {
    askAbort.current?.abort();
    abortActions();
    setAnswer(prev => prev.status === "thinking" || prev.status === "streaming" ? idle : prev);
    setMode("search");
    setActive(0);
  }, [abortActions, setMode]);

  const choose = useCallback((entry: Entry | undefined) => {
    if (!entry) return;
    if (entry.kind === "item") {
      onSelect?.(entry.item);
      entry.item.onSelect?.();
      showFlash(entry.item.label);
      return;
    }
    if (entry.kind === "ask" || entry.kind === "question") { ask(entry.question); return; }
    runAction(entry.action);
  }, [onSelect, showFlash, ask, runAction]);

  const move = useCallback((delta: number) => {
    if (!entries.length) return;
    scrollIntent.current = true;
    keyboardMove.current = true;
    setActive((activeIndex + delta + entries.length) % entries.length);
  }, [entries.length, activeIndex]);

  useLayoutEffect(() => {
    if (!scrollIntent.current) return;
    scrollIntent.current = false;
    revealRow(rootRef.current, activeEntry?.key);
  });

  const enter = useCallback(() => {
    if (view === "answer" && answer.status === "error") { ask(answer.question); return; }
    if (view === "answer" && answer.status !== "done") return;
    choose(activeEntry);
  }, [view, answer.status, answer.question, ask, choose, activeEntry]);

  const tab = useCallback(() => {
    if (!onAsk) return false;
    if (mode === "search") { if (trimmed) ask(trimmed); else toAsk(); return true; }
    if (view === "prompt") { toSearch(); return true; }
    return false;
  }, [onAsk, mode, trimmed, view, ask, toAsk, toSearch]);

  const escape = useCallback(() => {
    if (mode === "ask") { toSearch(); return; }
    if (query) { setQuery(""); setActive(0); return; }
    onClose?.();
  }, [mode, query, toSearch, onClose]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); move(event.key === "ArrowDown" ? 1 : -1); return; }
    if (event.key === "Enter") { event.preventDefault(); enter(); return; }
    if (event.key === "Escape") { event.preventDefault(); escape(); return; }
    if (event.key === "Tab" && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) { if (tab()) event.preventDefault(); }
  };

  useEffect(() => {
    if (!hotkey) return;
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hotkey]);

  useEffect(() => () => {
    askAbort.current?.abort();
    actionAborts.current.forEach(controller => controller.abort());
    clearTimeout(flashTimer.current);
  }, []);

  const layoutKey = `${view}|${entries.map(e => e.key).join(",")}`;
  const { list: listRef, highlight: highlightRef } = useHighlight(activeEntry?.key, layoutKey, keyboardMove);

  const placeholderText = mode === "search" ? placeholder?.search ?? "搜索页面、任务或操作…" : placeholder?.ask ?? "向 Router 提问或发指令…";
  const modelMark = model.mark ?? <Bot size={15} strokeWidth={1.75} />;

  const entryRow = (entry: Entry) => {
    const isActive = entry.key === activeEntry?.key;
    const common = { id: optionId(entry.key), entryKey: entry.key, active: isActive, onHover: () => { keyboardMove.current = false; setActive(entries.indexOf(entry)); }, onChoose: () => { keyboardMove.current = false; setActive(entries.indexOf(entry)); choose(entry); inputRef.current?.focus({ preventScroll: true }); } };
    if (entry.kind === "item") {
      const { item } = entry;
      return <Row key={entry.key} {...common} icon={item.icon ?? <CornerDownLeft size={16} strokeWidth={1.75} />} label={item.label} meta={item.meta}
        end={item.shortcut ? <Kbd keys={item.shortcut} size="sm" className={styles.kbd} /> : undefined} />;
    }
    if (entry.kind === "ask") {
      return <Row key={entry.key} {...common} icon={modelMark} label={<>问 Router：<span className={styles.quoted}>“{entry.question}”</span></>}
        end={<Kbd keys={mode === "search" ? "tab" : "enter"} size="sm" className={styles.kbd} />} />;
    }
    if (entry.kind === "question") {
      return <Row key={entry.key} {...common} icon={<MessageSquare size={16} strokeWidth={1.75} />} label={entry.question} />;
    }
    const { action } = entry;
    const state = actionStates[action.id];
    const status = state?.status ?? "idle";
    const label = state ? state.label : action.label;
    const meta = status === "done" ? action.doneMeta ?? action.meta : status === "error" ? "按 Enter 重试" : action.meta;
    const end = status === "running" ? <Spinner /> : status === "done" ? <span className={styles.done}><DrawnCheck reduced={reduced} /></span>
      : status === "error" ? <span className={styles.failed}><CircleAlert size={16} strokeWidth={1.75} /></span> : null;
    return <Row key={entry.key} {...common} status={status} icon={action.mark ?? <CornerDownLeft size={15} strokeWidth={1.75} />}
      label={<Swap id={`${status}:${label}`} reduced={reduced}>{label}</Swap>}
      meta={meta ? <Swap id={`${status}:${meta}`} reduced={reduced}>{meta}</Swap> : undefined}
      end={<span className={styles.statusSlot}><AnimatePresence initial={false} mode="popLayout">
        {end ? <motion.span key={status} className={styles.statusIcon} initial={{ opacity: 0, scale: reduced ? 1 : .7 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: reduced ? 1 : .7 }} transition={{ duration: motionTokens.duration.fast, ease }}>{end}</motion.span> : null}
      </AnimatePresence></span>} />;
  };

  const list = (
    <div ref={listRef} className={styles.list} role="listbox" id={listId} aria-label={view === "answer" ? "后续操作" : view === "prompt" ? "推荐问题" : "搜索结果"}>
      <div ref={highlightRef} className={styles.highlight} aria-hidden="true" />
      {noResults ? <div className={styles.empty}>没有匹配「{trimmed}」的页面或任务</div> : null}
      {groups.map((group, index) => <div key={group.heading ?? index} role="group" aria-label={group.heading} className={styles.group}>
        {group.heading ? <div className={styles.groupHead} aria-hidden="true">{group.heading}</div> : null}
        {group.entries.map(entryRow)}
      </div>)}
    </div>
  );

  const sourceCount = answer.sources.length;
  const phase = answer.status === "error" ? "error" : answer.status === "done" ? "done" : answer.status === "streaming" ? "streaming" : "thinking";
  const phaseLabel = phase === "error" ? "无法获得回复"
    : phase === "done" ? "已回复"
    : phase === "streaming" ? "Router 正在回复" : thinkingLabel;

  const openSource = (source: AiCommandSource) => {
    if (source.href) { window.open(source.href, "_blank", "noopener,noreferrer"); return; }
    if (onSourceSelect) { onSourceSelect(source); return; }
  };

  const cite = (n: number, key: number) => {
    const source = answer.sources[n - 1]!;
    return <button key={key} type="button" className={styles.cite} data-focused={focusedSource === n ? "" : undefined}
      aria-label={`引用 ${n}：${source.description ?? source.title}`}
      onPointerEnter={() => setFocusedSource(n)} onPointerLeave={() => setFocusedSource(null)} onFocus={() => setFocusedSource(n)} onBlur={() => setFocusedSource(null)}
      onClick={() => openSource(source)}>{n}</button>;
  };

  const formatInline = (text: string): ReactNode => text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g).map((seg, idx) => {
    if (seg.startsWith("**") && seg.endsWith("**") && seg.length > 4) return <strong key={idx} className={styles.inlineBold}>{seg.slice(2, -2)}</strong>;
    if (seg.startsWith("`") && seg.endsWith("`") && seg.length > 2) return <code key={idx} className={styles.inlineCode}>{seg.slice(1, -1)}</code>;
    return seg;
  });

  const renderChunk = (chunk: string, index: number) => {
    const out: ReactNode[] = [];
    const parts = chunk.split(/(\[\d+\])/);
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      const marker = /^\[(\d+)\]$/.exec(part);
      if (marker) { out.push(answer.sources[Number(marker[1]) - 1] ? cite(Number(marker[1]), i) : part); continue; }
      const next = /^\[(\d+)\]$/.exec(parts[i + 1] ?? "");
      if (!next || !answer.sources[Number(next[1]) - 1]) { if (part) out.push(<span key={`t${i}`}>{formatInline(part)}</span>); continue; }
      const word = /^([\s\S]*?)(\S*)\s*$/.exec(part)!;
      if (word[1]) out.push(<span key={`w${i}a`}>{formatInline(word[1])}</span>);
      const tail = /^[.,;:!?)]+/.exec(parts[i + 2] ?? "")?.[0] ?? "";
      if (tail) parts[i + 2] = parts[i + 2]!.slice(tail.length);
      out.push(<span key={`w${i}`} className={styles.nowrap}>{word[2]}{cite(Number(next[1]), i + 1)}{tail}</span>);
      i++;
    }
    return <span key={index} className={styles.chunk}>{out}</span>;
  };

  const answerBody = (
    <div className={styles.answer}>
      <div className={styles.status}>
        <span className={cx(styles.icon, phase === "error" && styles.failed)} aria-hidden="true">
          <Swap id={phase === "error" ? "error" : "model"} reduced={reduced}>{phase === "error" ? <CircleAlert size={16} strokeWidth={1.75} /> : modelMark}</Swap>
        </span>
        <Swap id={phaseLabel} reduced={reduced} className={styles.statusLabel}>
          {phase === "thinking" || phase === "streaming" ? <TextShimmer duration={1.4}>{phaseLabel}</TextShimmer> : phaseLabel}
        </Swap>
        <span className={styles.statusEnd}>
          {phase === "done" && answer.elapsed !== undefined ? <motion.span className={styles.elapsed} initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: motionTokens.duration.fast }}>{formatSeconds(answer.elapsed)}</motion.span> : null}
          {phase === "done" ? <motion.span initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: motionTokens.duration.fast }} className={styles.copyWrap}>
            <CopyButton value={plainAnswer(answer.text ?? "", answer.sources)} label="复制回复" iconOnly variant="plain" onCopied={() => announce("已复制回复")} />
          </motion.span> : null}
          {phase === "error" ? <Button size="sm" variant="secondary" onPointerDown={event => event.preventDefault()} onClick={() => { ask(answer.question); inputRef.current?.focus({ preventScroll: true }); }}>
            <RotateCcw size={14} strokeWidth={1.75} aria-hidden="true" />重试
          </Button> : null}
        </span>
      </div>
      {sourceCount ? <div className={styles.sources} role="list" aria-label="来源">
        {answer.sources.map((source, index) => <motion.button key={source.id} type="button" role="listitem" className={styles.source}
          data-focused={focusedSource === index + 1 ? "" : undefined} title={source.description ?? source.title}
          aria-label={`来源 ${index + 1}：${source.description ?? source.title}`}
          initial={{ opacity: 0, y: reduced ? 0 : 2 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: motionTokens.duration.fast, ease, delay: reduced ? 0 : index * motionTokens.stagger.item }}
          onPointerEnter={() => setFocusedSource(index + 1)} onPointerLeave={() => setFocusedSource(null)} onFocus={() => setFocusedSource(index + 1)} onBlur={() => setFocusedSource(null)}
          onClick={() => openSource(source)}>
          <span className={styles.sourceNum}>{index + 1}</span>
          {source.mark ? <span className={styles.sourceMark} aria-hidden="true">{source.mark}</span> : null}
          <span className={styles.sourceTitle}>{source.title}</span>
        </motion.button>)}
      </div> : null}
      {phase === "error" ? <p className={styles.errorText}>{answer.error}</p> : phase === "done" && answer.text ? <p className={styles.text}>{renderChunk(answer.text, 0)}</p> : chunks.length ? <p className={styles.text}>{chunks.map(renderChunk)}</p> : null}
    </div>
  );

  const hints: { key: "up" | "down" | "enter" | "tab" | "esc" | "nav"; label: string }[] = view === "search"
    ? [{ key: "nav", label: "选择" }, { key: "enter", label: "打开" }, ...(onAsk ? [{ key: "tab" as const, label: "问 Router" }] : [])]
    : view === "prompt" ? [{ key: "nav", label: "选择" }, { key: "enter", label: "提问" }, { key: "esc", label: "返回" }]
    : [{ key: "nav", label: "选择" }, { key: "enter", label: answer.status === "error" ? "重试" : "执行" }, { key: "esc", label: "返回" }];

  const rootStyle = { ...style, "--aic-height": `${height}px` } as CSSProperties;
  const viewMotion = {
    initial: { opacity: 0, y: reduced ? 0 : 2 },
    animate: { opacity: 1, y: 0, transition: { duration: motionTokens.duration.fast, ease } },
    exit: { opacity: 0, transition: { duration: motionTokens.duration.instant, ease } },
  };

  return <div ref={rootRef} className={cx(styles.root, elevated && styles.elevated, className)} style={rootStyle} data-mode={mode}
    role="search" aria-label={ariaLabel}>
    <div className={styles.bar}>
      <span className={styles.barIcon} aria-hidden="true">
        <Swap id={mode} reduced={reduced}>{mode === "search" ? <Search size={16} strokeWidth={1.75} /> : modelMark}</Swap>
      </span>
      <input ref={inputRef} className={styles.input} value={query} placeholder={placeholderText} spellCheck={false} autoComplete="off" autoCorrect="off"
        role="combobox" aria-expanded="true" aria-controls={listId} aria-autocomplete="list" aria-label={mode === "search" ? "搜索或提问" : "问 Router"}
        aria-activedescendant={activeEntry ? optionId(activeEntry.key) : undefined}
        onChange={event => { setQuery(event.target.value); setActive(0); }} onKeyDown={onKeyDown} />
      {onAsk && (
        <div className={styles.modes} role="group" aria-label="模式" data-mode={mode}>
          <span className={styles.modePill} aria-hidden="true" />
          <button type="button" className={styles.modeButton} aria-pressed={mode === "search"} onPointerDown={event => event.preventDefault()}
            onClick={() => { if (mode !== "search") toSearch(); inputRef.current?.focus({ preventScroll: true }); }}>搜索</button>
          <button type="button" className={styles.modeButton} aria-pressed={mode === "ask"} onPointerDown={event => event.preventDefault()}
            onClick={() => { if (mode !== "ask") toAsk(); inputRef.current?.focus({ preventScroll: true }); }}>问 Router</button>
        </div>
      )}
    </div>

    <div className={styles.body}>
      <AnimatePresence initial={false}>
        {view === "answer"
          ? <motion.div key="answer" ref={answerView} data-view="answer" className={styles.view} {...viewMotion}
            onWheel={event => { if (event.deltaY < 0) follow.current = false; }} onTouchMove={() => { follow.current = false; }}>
            {answerBody}
            {groups.length ? <motion.div initial={{ opacity: 0, y: reduced ? 0 : 4 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: motionTokens.duration.standard, ease }} className={styles.actions}>{list}</motion.div> : null}
          </motion.div>
          : <motion.div key={view} data-view={view} className={styles.view} {...viewMotion}>{list}</motion.div>}
      </AnimatePresence>
    </div>

    <div className={styles.footer}>
      <Swap id={flash ? `flash:${flash.id}` : "model"} reduced={reduced} className={styles.footerStart}>
        {flash
          ? <span className={styles.footerItem}><span className={cx(styles.footerIcon, styles.done)}><Check size={14} strokeWidth={2} aria-hidden="true" /></span><span className={styles.footerText}>{flash.text}</span></span>
          : <span className={styles.footerItem}><span className={styles.footerIcon} aria-hidden="true">{modelMark}</span><span className={styles.footerText}>{model.name}</span></span>}
      </Swap>
      <Swap id={hints.map(h => h.label).join("|")} reduced={reduced} className={styles.hints}>
        <span className={styles.hintRow} aria-hidden="true">
          {hints.map(hint => hint.key === "nav"
            ? <span key="nav" className={cx(styles.hint, styles.hintNav)}><Kbd keys="up" size="sm" /><Kbd keys="down" size="sm" />{hint.label}</span>
            : <span key={hint.key} className={styles.hint}><Kbd keys={hint.key} size="sm" />{hint.label}</span>)}
        </span>
      </Swap>
    </div>
    <div className={styles.srOnly} role="status" aria-live="polite">{announcement}</div>
  </div>;
}

export default AiCommand;
