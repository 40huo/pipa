"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, FocusEvent, KeyboardEvent, ReactNode } from "react";
import { AnimatePresence, animate, motion, useIsPresent, useMotionValue, useMotionValueEvent, useReducedMotion } from "motion/react";
import { ArrowUpRight, Check, Hand, Pause, Play, RotateCcw, Square, X } from "lucide-react";
import { motionTokens } from "../lib/motion-tokens";
import { Button } from "../button/button";
import { createRunClock, formatClock, formatSpan } from "./agent-status-clock";
import { Orb, RollingLabel, StaticLabel, StepList, StepSegments } from "./agent-status-parts";
import type { LabelView } from "./agent-status-parts";
import type { AgentActivity, AgentInfo, AgentRunStatus, AgentStep } from "./agent-status-types";
import styles from "./agent-status.module.css";

export type { AgentActivity, AgentIcon, AgentInfo, AgentRunStatus, AgentStep, AgentStepStatus } from "./agent-status-types";

export interface AgentStatusProps {
  status: AgentRunStatus;
  activity?: AgentActivity;
  steps?: AgentStep[];
  startedAt?: number | Date;
  endedAt?: number | Date;
  agent?: AgentInfo;
  idleLabel?: string;
  emptyText?: string;
  openLabel?: string;
  onPause?: () => void;
  onResume?: () => void;
  onStop?: () => void;
  onApprove?: () => void;
  onDeny?: () => void;
  onRetry?: () => void;
  onOpenRun?: () => void;
  settleAfter?: number | null;
  align?: "start" | "center" | "end";
  expanded?: boolean;
  defaultExpanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  maxSteps?: number;
  notice?: string;
  className?: string;
}

const PILL = 32;
const PANEL = 360;
const COMPACT = 400;
const serverNow = () => 0;
const defaultAgent: AgentInfo = { name: "Router" };
const toMs = (value: number | Date | undefined) => value instanceof Date ? value.getTime() : value;
const even = (value: number) => Math.ceil(value / 2) * 2;
const ease = [...motionTokens.ease.standard] as [number, number, number, number];

function Leaving({ children, className, onLeave, reduced }: { children: ReactNode; className?: string; onLeave: () => void; reduced: boolean }) {
  const present = useIsPresent();
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!present && ref.current?.contains(document.activeElement)) onLeave();
  }, [present, onLeave]);
  return <motion.span ref={ref} className={className} initial={{ opacity: 0 }} animate={{ opacity: 1, transition: { duration: reduced ? 0 : motionTokens.duration.fast, delay: reduced ? 0 : .06, ease } }} exit={{ opacity: 0, transition: { duration: reduced ? 0 : .1, ease } }}>{children}</motion.span>;
}

export function AgentStatus({
  status, activity, steps = [], startedAt, endedAt, agent = defaultAgent,
  idleLabel = "Router 就绪", emptyText, openLabel = "打开工作台",
  onPause, onResume, onStop, onApprove, onDeny, onRetry, onOpenRun,
  settleAfter = 4000, align = "center", expanded: expandedProp, defaultExpanded = false, onExpandedChange, maxSteps = 5, notice, className,
}: AgentStatusProps) {
  const reduced = useReducedMotion() ?? false;
  const panelId = useId();
  const start = toMs(startedAt), end = toMs(endedAt);
  const rootRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLButtonElement>(null);
  const ghostCollapsed = useRef<HTMLDivElement>(null);
  const ghostExpanded = useRef<HTMLDivElement>(null);

  const [ownExpanded, setOwnExpanded] = useState(defaultExpanded);
  const expanded = expandedProp ?? ownExpanded;
  const setExpanded = useCallback((next: boolean) => {
    if (expandedProp === undefined) setOwnExpanded(next);
    onExpandedChange?.(next);
  }, [expandedProp, onExpandedChange]);
  const focusHead = useCallback(() => headRef.current?.focus({ preventScroll: true }), []);

  const terminalKey = status === "done" || status === "stopped" ? `${status}:${end ?? start ?? 0}` : null;
  const [settledKey, setSettledKey] = useState<string | null>(null);
  useEffect(() => {
    if (!terminalKey || settleAfter == null) return;
    const id = window.setTimeout(() => setSettledKey(terminalKey), settleAfter);
    return () => window.clearTimeout(id);
  }, [terminalKey, settleAfter]);
  const view: AgentRunStatus = terminalKey && settledKey === terminalKey ? "idle" : status;

  const [clock] = useState(createRunClock);
  useEffect(() => { clock.sync({ startedAt: start, status, endedAt: end }); }, [clock, start, status, end]);
  const now = useSyncExternalStore(clock.subscribe, clock.getSnapshot, serverNow);
  const elapsed = clock.since(start, now);
  const timerText = formatClock(elapsed);

  let label: LabelView;
  if (view === "working") label = { key: `working:${activity?.label ?? ""}`, text: activity?.label ?? "运行中", icon: activity?.icon, progress: activity?.progress, tone: "live" };
  else if (view === "needs-input") label = { key: `input:${activity?.label ?? ""}`, text: activity?.label ?? "等你决定", icon: activity?.icon ?? Hand, tone: "plain" };
  else if (view === "paused") label = { key: "paused", text: "已暂停", icon: Pause, tone: "quiet" };
  else if (view === "done") label = { key: `done:${activity?.label ?? ""}`, text: `用时 ${formatSpan(elapsed)}${activity?.label ? ` · ${activity.label}` : ""}`, tone: "plain" };
  else if (view === "failed") label = { key: `failed:${activity?.label ?? ""}`, text: activity?.label ?? "执行失败", tone: "plain" };
  else if (view === "stopped") label = { key: "stopped", text: `已停止 · ${formatSpan(elapsed)}`, tone: "quiet" };
  else label = { key: `idle:${idleLabel}`, text: idleLabel, tone: "quiet" };

  const [natural, setNatural] = useState({ collapsed: 0, expanded: 0 });
  const [avail, setAvail] = useState(0);
  const [bodyH, setBodyH] = useState(0);
  useLayoutEffect(() => {
    const a = ghostCollapsed.current, b = ghostExpanded.current, root = rootRef.current;
    const headerRow = root?.closest("header")?.firstElementChild as HTMLElement | null;
    const observeTarget = headerRow ?? root?.parentElement ?? null;
    if (!a || !b || typeof ResizeObserver === "undefined") return;
    const measure = () => setNatural(prev => {
      const collapsed = even(a.getBoundingClientRect().width), expandedWidth = even(b.getBoundingClientRect().width);
      return prev.collapsed === collapsed && prev.expanded === expandedWidth ? prev : { collapsed, expanded: expandedWidth };
    });
    const updateAvail = () => {
      if (!observeTarget || !root) return;
      if (!headerRow) {
        setAvail(Math.floor(observeTarget.getBoundingClientRect().width));
        return;
      }
      const actionsBox = root.parentElement;
      let used = 32;
      for (const child of Array.from(headerRow.children)) {
        if (child === actionsBox) continue;
        used += child.getBoundingClientRect().width + 8;
      }
      if (actionsBox) {
        for (const child of Array.from(actionsBox.children)) {
          if (child === root) continue;
          used += child.getBoundingClientRect().width + 8;
        }
      }
      setAvail(Math.max(128, Math.floor(headerRow.clientWidth - used)));
    };
    measure();
    updateAvail();
    const ghosts = new ResizeObserver(measure);
    ghosts.observe(a);
    ghosts.observe(b);
    const room = new ResizeObserver(updateAvail);
    if (observeTarget) room.observe(observeTarget);
    const mut = headerRow && typeof MutationObserver !== "undefined"
      ? new MutationObserver(updateAvail)
      : null;
    if (headerRow && mut) mut.observe(headerRow, { childList: true, subtree: false });
    const actionsBox = root?.parentElement;
    const actMut = actionsBox && actionsBox !== headerRow && typeof MutationObserver !== "undefined"
      ? new MutationObserver(updateAvail)
      : null;
    if (actionsBox && actMut) actMut.observe(actionsBox, { childList: true });
    return () => { ghosts.disconnect(); room.disconnect(); mut?.disconnect(); actMut?.disconnect(); };
  }, []);
  const bodyRef = useCallback((node: HTMLDivElement | null) => {
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setBodyH(Math.ceil(node.offsetHeight)));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const compact = avail > 0 && avail < COMPACT;
  const collapsedInline = view === "needs-input" && (onApprove || onDeny) ? "approval" : view === "failed" && onRetry ? "retry" : null;
  const inline = expanded ? null : collapsedInline;
  const hasTimer = start !== undefined && (view === "working" || view === "paused" || view === "needs-input");
  const timerCollapsed = hasTimer && !(compact && collapsedInline);
  const timerVisible = expanded ? hasTimer : timerCollapsed;

  const collapsedW = natural.collapsed ? avail ? Math.min(natural.collapsed, avail) : natural.collapsed : 0;
  const [panelBase, setPanelBase] = useState(PANEL);
  const toggle = () => {
    if (!expanded) setPanelBase(Math.max(PANEL, collapsedW));
    setExpanded(!expanded);
  };
  const viewportCap = typeof window !== "undefined" ? Math.max(240, window.innerWidth - 56) : panelBase;
  const panelW = Math.min(viewportCap, panelBase);
  const width = expanded ? panelW : collapsedW;
  const height = expanded && bodyH ? PILL + bodyH : PILL;

  const surfaceW = useMotionValue<number | string>("max-content");
  const rootW = useMotionValue<number | string>("auto");
  const surfaceH = useMotionValue(PILL);
  const ready = useRef(false);
  const lastExpanded = useRef(expanded);
  const fadeBase = useRef(0);

  const paintFade = useCallback((value: number | string) => {
    const node = surfaceRef.current;
    if (!node) return;
    const room = typeof value === "number" ? value : fadeBase.current;
    node.style.setProperty("--fade", `${Math.min(24, Math.max(0, fadeBase.current - room))}px`);
  }, []);
  useMotionValueEvent(surfaceW, "change", paintFade);

  useLayoutEffect(() => {
    if (!collapsedW) return;
    const toggled = lastExpanded.current !== expanded;
    lastExpanded.current = expanded;
    if (!ready.current || reduced) {
      ready.current = true;
      surfaceW.jump(width);
      rootW.jump(collapsedW);
      return;
    }
    animate(surfaceW, width, toggled ? motionTokens.spring.smooth : { ...motionTokens.spring.snappy } as const);
    animate(rootW, collapsedW, { ...motionTokens.spring.snappy } as const);
  }, [width, collapsedW, expanded, reduced, surfaceW, rootW]);

  useLayoutEffect(() => {
    if (!ready.current || reduced) { surfaceH.jump(height); return; }
    animate(surfaceH, height, motionTokens.spring.smooth);
  }, [height, reduced, surfaceH]);

  useLayoutEffect(() => {
    fadeBase.current = expanded ? natural.expanded : natural.collapsed;
    paintFade(surfaceW.get());
  }, [expanded, natural, paintFade, surfaceW]);

  useEffect(() => {
    if (!expanded) return;
    const onDown = (event: PointerEvent) => { if (!surfaceRef.current?.contains(event.target as Node)) setExpanded(false); };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [expanded, setExpanded]);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || !expanded) return;
    event.stopPropagation();
    setExpanded(false);
    focusHead();
  };
  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (event.relatedTarget || !expanded) return;
    const from = event.target;
    requestAnimationFrame(() => { if (!from.isConnected && document.activeElement === document.body) focusHead(); });
  };

  const [opened, setOpened] = useState(false);
  useEffect(() => {
    if (!opened) return;
    const id = window.setTimeout(() => setOpened(false), 1600);
    return () => window.clearTimeout(id);
  }, [opened]);

  const primary = view === "working" && onPause ? { label: "暂停", Icon: Pause, run: onPause, accent: false }
    : view === "paused" && onResume ? { label: "继续", Icon: Play, run: onResume, accent: true }
      : view === "needs-input" && onApprove ? { label: "处理待决", Icon: Check, run: () => { onApprove(); setExpanded(false); }, accent: true }
        : view === "failed" && onRetry ? { label: "重试", Icon: RotateCcw, run: onRetry, accent: true } : null;
  const secondary = (view === "working" || view === "paused") && onStop ? { label: "停止", Icon: Square, run: onStop }
    : view === "needs-input" && onDeny ? { label: "稍后", Icon: X, run: onDeny } : null;

  const inlineButtons = (ghost: boolean) => {
    const tab = ghost ? -1 : undefined;
    if (collapsedInline === "retry") return <Button variant="primary" size="sm" tabIndex={tab} className={`${styles.inlineButton} ${styles.accentButton} ${compact ? styles.iconButton : ""}`} aria-label={compact ? "重试" : undefined} onClick={onRetry}>
      <RotateCcw size={14} strokeWidth={1.75} aria-hidden="true" />{compact ? null : "重试"}
    </Button>;
    return <>
      {onDeny ? <Button variant="secondary" size="sm" tabIndex={tab} className={`${styles.inlineButton} ${compact ? styles.iconButton : ""}`} aria-label={compact ? "稍后" : undefined} onClick={onDeny}>
        {compact ? <X size={14} strokeWidth={1.75} aria-hidden="true" /> : "稍后"}
      </Button> : null}
      {onApprove ? <Button variant="primary" size="sm" tabIndex={tab} className={`${styles.inlineButton} ${styles.accentButton} ${compact ? styles.iconButton : ""}`} aria-label={compact ? "去决定" : undefined} onClick={onApprove}>
        {compact ? <Check size={14} strokeWidth={1.75} aria-hidden="true" /> : "去决定"}
      </Button> : null}
    </>;
  };

  const started = steps.some(step => step.status !== "pending");
  const activeIndex = steps.findIndex(step => step.status === "active" || step.status === "waiting" || step.status === "failed");
  const finished = steps.filter(step => step.status === "done" || step.status === "skipped").length;
  const stepText = !steps.length ? "" : activeIndex >= 0 ? `${activeIndex + 1} / ${steps.length}` : `${finished} / ${steps.length}`;
  const spoken = view === "done" ? `${agent.name}：完成，耗时 ${formatSpan(elapsed)}` : view === "stopped" ? `${agent.name}：已停止` : `${agent.name}：${label.text}`;
  const headLabel = `${agent.name}：${label.text}${label.progress ? ` ${label.progress.value}/${label.progress.total}` : ""}${timerVisible ? `，耗时 ${timerText}` : ""}`;
  const surfaceStyle = { width: surfaceW, height: surfaceH, "--panel-w": `${panelW - 2}px` } as unknown as CSSProperties;

  return <motion.div ref={rootRef} className={[styles.root, className].filter(Boolean).join(" ")} data-align={align} style={{ width: rootW }}>
    <motion.div ref={surfaceRef} className={styles.surface} data-expanded={expanded} data-state={view} style={surfaceStyle} onKeyDown={onKeyDown} onBlur={onBlur}>
      <div className={styles.row}>
        <button ref={headRef} type="button" className={styles.head} data-actions={inline ? "" : undefined} aria-expanded={expanded} aria-controls={expanded ? panelId : undefined} aria-label={headLabel} onClick={toggle}>
          <Orb state={view} mark={agent.mark} reduced={reduced} />
          <RollingLabel view={label} reduced={reduced} />
          <AnimatePresence mode="popLayout" initial={false}>
            {timerVisible ? <motion.span key="timer" className={styles.timer} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, transition: { duration: reduced ? 0 : .1 } }} transition={{ duration: reduced ? 0 : motionTokens.duration.fast, ease }}>{timerText}</motion.span> : null}
          </AnimatePresence>
        </button>
        <AnimatePresence mode="popLayout" initial={false}>
          {inline ? <Leaving key={`${inline}:${compact}`} className={styles.actions} onLeave={focusHead} reduced={reduced}>{inlineButtons(false)}</Leaving> : null}
        </AnimatePresence>
      </div>
      <AnimatePresence initial={false}>
        {expanded ? <motion.div key="body" ref={bodyRef} id={panelId} role="region" aria-label={`${agent.name} 运行详情`} className={styles.body}
          initial={{ opacity: 0 }} animate={{ opacity: 1, transition: { duration: reduced ? 0 : .2, delay: reduced ? 0 : .08, ease } }} exit={{ opacity: 0, transition: { duration: reduced ? 0 : .1, ease } }}>
          {started ? <>
            <div className={styles.progress}>
              <div className={styles.meta}><span className={styles.agentName}>{agent.name}</span><span>{stepText}</span></div>
              <StepSegments steps={steps} progress={activity?.progress} />
            </div>
            <StepList steps={steps} progress={view === "working" || view === "paused" ? activity?.progress : undefined} running={view === "working"} clock={clock} now={now} reduced={reduced} limit={maxSteps} onStepPick={() => setExpanded(false)} />
          </> : <p className={styles.empty}>{emptyText ?? "当前没有活跃任务或待决事项。"}</p>}
          {primary || secondary || onOpenRun ? <div className={styles.footer}>
            <AnimatePresence mode="popLayout" initial={false}>
              {primary ? <Leaving key="primary" className={styles.slot} onLeave={focusHead} reduced={reduced}>
                <Button variant={primary.accent ? "primary" : "secondary"} size="sm" className={primary.accent ? styles.accentButton : undefined} onClick={primary.run}>
                  <primary.Icon size={14} strokeWidth={1.75} aria-hidden="true" />{primary.label}
                </Button>
              </Leaving> : null}
              {secondary ? <Leaving key="secondary" className={styles.slot} onLeave={focusHead} reduced={reduced}>
                <Button variant="secondary" size="sm" onClick={secondary.run}>
                  <secondary.Icon size={14} strokeWidth={1.75} aria-hidden="true" />{secondary.label}
                </Button>
              </Leaving> : null}
            </AnimatePresence>
            {onOpenRun ? <Button variant="ghost" size="sm" className={compact ? `${styles.open} ${styles.openIcon}` : styles.open} aria-label={compact ? opened ? "已打开" : openLabel : undefined} onClick={() => { onOpenRun(); setOpened(true); setExpanded(false); }}>
              {compact ? opened ? <Check size={14} strokeWidth={1.75} aria-hidden="true" /> : <ArrowUpRight size={14} strokeWidth={1.75} aria-hidden="true" />
                : opened ? <><Check size={14} strokeWidth={1.75} aria-hidden="true" />已打开</> : <>{openLabel}<ArrowUpRight size={14} strokeWidth={1.75} aria-hidden="true" /></>}
            </Button> : null}
          </div> : null}
        </motion.div> : null}
      </AnimatePresence>
    </motion.div>

    <div className={styles.ghosts} aria-hidden="true" inert>
      <div ref={ghostCollapsed} className={styles.ghost}>
        <span className={styles.head} data-actions={collapsedInline ? "" : undefined}>
          <span className={styles.orbSpace} />
          <StaticLabel view={label} />
          {timerCollapsed ? <span className={styles.timer}>{timerText}</span> : null}
        </span>
        {collapsedInline ? <span className={styles.actions}>{inlineButtons(true)}</span> : null}
      </div>
      <div ref={ghostExpanded} className={styles.ghost}>
        <span className={styles.head}>
          <span className={styles.orbSpace} />
          <StaticLabel view={label} />
          {hasTimer ? <span className={styles.timer}>{timerText}</span> : null}
        </span>
      </div>
    </div>
    <span className={styles.srOnly} role="status">{[spoken, notice].filter(Boolean).join("。")}</span>
  </motion.div>;
}

export default AgentStatus;
