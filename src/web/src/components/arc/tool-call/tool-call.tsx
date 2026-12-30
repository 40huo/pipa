"use client";

import { createContext, useContext, useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import { AnimatePresence, animate, motion, useReducedMotion } from "motion/react";
import type { AnimationPlaybackControls, Transition } from "motion/react";
import { Ban, ChevronDown, CircleAlert, Minus, RotateCcw, ShieldQuestionMark } from "lucide-react";
import { Button } from "../button/button";
import { CopyButton } from "../copy-button/copy-button";
import { TextShimmer } from "../text-shimmer/text-shimmer";
import { motionTokens } from "../lib/motion-tokens";
import { toolCallSampleList, toolCallSamples } from "./tool-call-data";
import { ToolMark, toolKey, toolName } from "./tool-call-marks";
import { InputList, OutputView, inputText, outputText, summarize } from "./tool-call-output";
import type { ToolCallData, ToolCallRenderInput, ToolCallRenderOutput, ToolCallStatus } from "./tool-call-types";
import styles from "./tool-call.module.css";

export type { ToolCallCustomTool, ToolCallData, ToolCallInput, ToolCallInputView, ToolCallListItem, ToolCallOutput, ToolCallRenderInput, ToolCallRenderOutput, ToolCallStatus, ToolCallTool, ToolCallToolId, ToolCallValue } from "./tool-call-types";
export { toolCallSampleList, toolCallSamples } from "./tool-call-data";

const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(" ");

/** 640ms, 1.2s, 12s: short and tabular, so a duration never shifts its neighbours. */
export function formatDuration(ms?: number) {
  if (ms === undefined || !Number.isFinite(ms)) return undefined;
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`;
}

const titleFor = (call: ToolCallData, status: ToolCallStatus) => call.titles?.[status] ?? call.title;

function describe(call: ToolCallData, status: ToolCallStatus) {
  const name = toolName(call.tool);
  const title = titleFor(call, status);
  if (status === "running") return `${name}: ${title}`;
  if (status === "success") return `${name}: ${[title, call.summary ?? summarize(call.output)].filter(Boolean).join(", ")}`;
  if (status === "error") return `${name}: ${title}. ${call.message ?? ""}`.trim();
  if (status === "approval") return `${name}: ${title} needs your approval`;
  return `${name}：${title}，${statusLabel[status]}`;
}

const statusLabel: Record<ToolCallStatus, string> = { running: "运行中", success: "已完成", error: "失败", approval: "等待批准", denied: "已拒绝", unknown: "结果未记录" };

/* Height changes: one critically damped spring for every panel, row and fold, or an instant cut with reduced motion. */
const heightTransition = (reduced: boolean): Transition => reduced ? { duration: 0 } : { height: motionTokens.spring.smooth, opacity: { duration: motionTokens.duration.fast, ease: [...motionTokens.ease.standard] } };

/**
 * Springs an element to the height of its content whenever that content grows or shrinks (a reason line appearing,
 * actions wrapping), so the rows below glide instead of jumping. A width change from the container cuts straight to
 * the new height, so resizing the window never wobbles.
 */
function useAutoHeight(reduced: boolean) {
  const outer = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = outer.current, content = inner.current;
    if (!box || !content || typeof ResizeObserver === "undefined") return;
    let height = content.offsetHeight, width = content.offsetWidth;
    let controls: AnimationPlaybackControls | undefined;
    const release = () => { box.style.height = ""; box.style.overflow = ""; controls = undefined; };
    const observer = new ResizeObserver(() => {
      const nextHeight = content.offsetHeight, nextWidth = content.offsetWidth;
      const resized = nextWidth !== width;
      width = nextWidth;
      if (nextHeight === height) return;
      const from = controls ? box.getBoundingClientRect().height : height;
      height = nextHeight;
      controls?.stop();
      if (reduced || resized) { release(); return; }
      box.style.overflow = "hidden";
      controls = animate(box, { height: [from, nextHeight] }, { ...motionTokens.spring.smooth, onComplete: release });
    });
    observer.observe(content);
    return () => { observer.disconnect(); controls?.stop(); };
  }, [reduced]);
  return { outer, inner };
}

function Spinner() {
  return <svg className={styles.spinner} width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <circle cx="8" cy="8" r="6" stroke="currentColor" strokeOpacity=".2" strokeWidth="1.75" />
    <path d="M8 2a6 6 0 0 1 6 6" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
  </svg>;
}

/** The success tick draws itself once, quick to start and easing into place. */
function DrawnCheck({ reduced }: { reduced: boolean }) {
  return <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <motion.path d="M3.25 8.5 6.5 11.75 12.75 4.75" initial={reduced ? false : { pathLength: 0 }} animate={{ pathLength: 1 }} transition={{ duration: motionTokens.duration.standard, ease: [...motionTokens.ease.standard], delay: .04 }} />
  </svg>;
}

function StatusIcon({ status, reduced }: { status: ToolCallStatus; reduced: boolean }) {
  const icon = status === "running" ? <Spinner />
    : status === "success" ? <DrawnCheck reduced={reduced} />
    : status === "error" ? <CircleAlert size={16} strokeWidth={1.75} />
    : status === "approval" ? <ShieldQuestionMark size={16} strokeWidth={1.75} />
    : status === "unknown" ? <Minus size={16} strokeWidth={1.75} />
    : <Ban size={16} strokeWidth={1.75} />;
  return <span className={styles.status} aria-hidden="true">
    <AnimatePresence initial={false} mode="popLayout">
      <motion.span key={status} className={styles.statusIcon} data-status={status}
        initial={reduced ? { opacity: 0 } : { opacity: 0, scale: .6 }} animate={{ opacity: 1, scale: 1 }} exit={reduced ? { opacity: 0 } : { opacity: 0, scale: .6 }}
        transition={reduced ? { duration: 0 } : { ...motionTokens.spring.snappy, opacity: { duration: motionTokens.duration.instant } }}>{icon}</motion.span>
    </AnimatePresence>
  </span>;
}

function Section({ label, copy, bare, children }: { label: string; copy?: string; bare?: boolean; children: ReactNode }) {
  return <div className={styles.section} role="group" aria-label={label}>
    <div className={styles.sectionHead}>
      <span className={styles.sectionLabel} aria-hidden="true">{label}</span>
      {copy ? <CopyButton value={copy} label={`复制${label}`} iconOnly variant="plain" className={styles.copy} /> : null}
    </div>
    {bare ? children : <div className={styles.well}>{children}</div>}
  </div>;
}

type GroupContextValue = { touch: () => void };
const GroupContext = createContext<GroupContextValue | null>(null);

interface CallRowProps {
  call: ToolCallData;
  flush?: boolean;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  onApprove?: () => void;
  onDeny?: () => void;
  onRetry?: () => void;
  renderInput?: ToolCallRenderInput;
  renderOutput?: ToolCallRenderOutput;
  className?: string;
}

/** 只展示有实际回调的操作，转录里没有派发重试或批准的入口。 */
function CallRow({ call, flush = false, open: openProp, defaultOpen = false, onOpenChange, onApprove, onDeny, onRetry, renderInput, renderOutput, className }: CallRowProps) {
  const reduced = useReducedMotion() ?? false;
  const group = useContext(GroupContext);
  const id = useId();
  const [openState, setOpenState] = useState(defaultOpen);
  const open = openProp ?? openState;
  const { status } = call;
  const [seen, setSeen] = useState(status);
  const [announcement, setAnnouncement] = useState("");
  const { outer, inner } = useAutoHeight(reduced);

  if (seen !== status) {
    setSeen(status);
    setAnnouncement(describe(call, status));
  }

  const toggle = () => {
    group?.touch();
    const next = !open;
    if (openProp === undefined) setOpenState(next);
    onOpenChange?.(next);
  };

  const title = titleFor(call, status);
  const summary = call.summary ?? summarize(call.output);
  const duration = formatDuration(call.durationMs);
  const note = (status === "error" || status === "approval") && call.message ? call.message : undefined;
  const name = toolName(call.tool);
  const ids = { name: `${id}-name`, title: `${id}-title`, state: `${id}-state`, body: `${id}-body` };
  const stateText = status === "success" ? [statusLabel.success, summary, duration].filter(Boolean).join(", ") : status === "error" ? [statusLabel.error, call.message].filter(Boolean).join(": ") : statusLabel[status];

  const asideKind = status === "approval" && (onApprove || onDeny) ? "approval"
    : status === "error" && onRetry ? "retry"
    : status === "unknown" || status === "denied" ? "status"
    : status === "success" && (summary || duration) ? "meta" : null;
  const aside = asideKind === "approval"
    ? <span className={styles.actions}>
      {onDeny && <Button variant="secondary" size="sm" className={styles.action} onClick={onDeny} aria-label={`拒绝：${title}`}>拒绝</Button>}
      {onApprove && <Button variant="primary" size="sm" className={cx(styles.action, styles.allow)} onClick={onApprove} aria-label={`批准：${title}`}>批准</Button>}
    </span>
    : asideKind === "retry"
      ? <span className={styles.actions}>
        <Button variant="secondary" size="sm" className={styles.action} onClick={onRetry} aria-label={`重试：${title}`}><RotateCcw size={14} strokeWidth={1.75} aria-hidden="true" />重试</Button>
      </span>
      : asideKind === "meta"
        ? <span className={styles.meta} aria-hidden="true">
          {summary ? <span className={styles.metaSummary}>{summary}{duration ? <span className={styles.metaDot}>·</span> : null}</span> : null}
          {duration ? <span>{duration}</span> : null}
        </span>
        : asideKind === "status" ? <span className={styles.meta} aria-hidden="true">{statusLabel[status]}</span> : null;

  const customInput = renderInput?.(call);
  const custom = status === "success" ? renderOutput?.(call) : undefined;
  const result = status === "running" ? { label: "结果", body: <TextShimmer className={styles.pending}>等待工具返回</TextShimmer> }
    : status === "approval" ? { label: "结果", body: <p className={styles.pending}>等待批准后运行。</p> }
    : status === "denied" ? { label: "结果", body: <p className={styles.pending}>调用被拒绝。</p> }
    : call.output ? { label: status === "error" ? "错误详情" : "结果", body: custom ?? <OutputView output={call.output} />, copy: outputText(call.output) }
    : custom != null ? { label: "结果", body: custom }
    : status === "error" ? { label: "错误详情", body: <p className={styles.errorText}>{call.message ?? "工具执行失败"}</p>, copy: call.message }
    : { label: "结果", body: <p className={styles.pending}>暂时没有记录到结果。</p> };

  return <div className={cx(styles.call, flush ? styles.flush : styles.standalone, className)} data-status={status} data-open={open || undefined}>
    <div ref={outer} className={styles.headClip}>
      <div ref={inner} className={styles.head}>
        <button type="button" className={styles.toggle} aria-expanded={open} aria-controls={ids.body} aria-labelledby={name === title ? `${ids.title} ${ids.state}` : `${ids.name} ${ids.title} ${ids.state}`} onClick={toggle} />
        <ToolMark tool={call.tool} className={styles.mark} />
        <span className={styles.title} aria-hidden="true">
          <span id={ids.name} className={styles.srOnly}>{name}:</span>
          <span id={ids.title} className={styles.titleInner}><TextShimmer active={status === "running"} className={styles.titleText}>{title}</TextShimmer></span>
        </span>
        {note ? <span className={styles.note} aria-hidden="true">{note}</span> : null}
        <span className={styles.aside}>
          <AnimatePresence initial={false} mode="popLayout">
            {asideKind ? <motion.span key={asideKind} className={styles.asideInner} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: reduced ? 0 : motionTokens.duration.fast, ease: [...motionTokens.ease.standard] }}>{aside}</motion.span> : null}
          </AnimatePresence>
        </span>
        <StatusIcon status={status} reduced={reduced} />
        <span id={ids.state} className={styles.srOnly}>{stateText}</span>
        <ChevronDown size={16} strokeWidth={1.75} className={styles.chevron} aria-hidden="true" />
      </div>
    </div>
    <AnimatePresence initial={false}>
      {open ? <motion.div key="body" id={ids.body} className={styles.bodyClip} initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={heightTransition(reduced)}>
        <div className={styles.body}>
          {customInput
            ? <Section label={customInput.label ?? "参数"} copy={customInput.copy} bare={customInput.bare}>{customInput.body}</Section>
            : call.input && Object.keys(call.input).length
              ? <Section label="参数" copy={inputText(call.input)}><InputList input={call.input} /></Section>
              : null}
          <Section label={result.label} copy={result.copy}>{result.body}</Section>
        </div>
      </motion.div> : null}
    </AnimatePresence>
    <span className={styles.srOnly} role="status" aria-live="polite">{announcement}</span>
  </div>;
}

export interface ToolCallProps extends Partial<ToolCallData> {
  /** `card`（默认）带外框；`flush` 平铺进工作日志轨，无外框。 */
  variant?: "card" | "flush";
  /** Opens the Input and Output panel on first render. */
  defaultOpen?: boolean;
  /** Controls the panel. Pair with onOpenChange. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** 批准等待中的工具调用。 */
  onApprove?: () => void;
  /** 拒绝等待中的工具调用。 */
  onDeny?: () => void;
  /** 重试失败的工具调用。 */
  onRetry?: () => void;
  /** Draws a custom input view (such as an inline diff for file edits). */
  renderInput?: ToolCallRenderInput;
  /** Draws a custom result for a successful call. Return undefined to use the built in view. */
  renderOutput?: ToolCallRenderOutput;
  className?: string;
}

const defined = <T extends object>(value: T) => Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Partial<T>;

/**
 * An inline tool call for agent and chat transcripts: the tool's mark, what the model did, quiet meta, and a status.
 * Click the row to open the arguments and the result. With no props it shows a sample GitHub search.
 */
export function ToolCall({ variant = "card", defaultOpen, open, onOpenChange, onApprove, onDeny, onRetry, renderInput, renderOutput, className, ...data }: ToolCallProps) {
  const base: ToolCallData = data.title === undefined ? toolCallSamples.issues : { id: "tool-call", tool: "web", title: data.title, status: "success" };
  const call = { ...base, ...defined(data) } as ToolCallData;
  return <div className={styles.root}>
    <CallRow call={call} flush={variant === "flush"} defaultOpen={defaultOpen} open={open} onOpenChange={onOpenChange} onApprove={onApprove} onDeny={onDeny} onRetry={onRetry} renderInput={renderInput} renderOutput={renderOutput} className={className} />
  </div>;
}

export interface ToolCallGroupProps {
  /** `card`（默认）带外框；`flush` 平铺进工作日志轨，无外框。 */
  variant?: "card" | "flush";
  /** 覆盖组标题，例如工具只读分组用「已查阅 N 项」。 */
  label?: string;
  /** The calls in order. Defaults to four settled sample calls. */
  calls?: ToolCallData[];
  /** The agent is still working in this group, so the header keeps saying "Using" between calls. Defaults to any call running. */
  active?: boolean;
  /** Opens the list on first render. Defaults to open while any call is still running or waiting. */
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Folds the list once every call has finished, unless the person has opened or closed anything. Defaults to true. */
  autoCollapse?: boolean;
  onApprove?: (call: ToolCallData) => void;
  onDeny?: (call: ToolCallData) => void;
  onRetry?: (call: ToolCallData) => void;
  renderInput?: ToolCallRenderInput;
  renderOutput?: ToolCallRenderOutput;
  className?: string;
}

const isWaiting = (status: ToolCallStatus) => status === "running" || status === "approval" || status === "error";

/** "Used 4 tools" with a stack of the tools' marks. Opening it staggers the calls in; calls that need a decision open it on their own. */
export function ToolCallGroup({ variant = "card", label: labelProp, calls = toolCallSampleList, active: activeProp, defaultOpen, open: openProp, onOpenChange, autoCollapse = true, onApprove, onDeny, onRetry, renderInput, renderOutput, className }: ToolCallGroupProps) {
  const reduced = useReducedMotion() ?? false;
  const id = useId();
  const [openState, setOpenState] = useState(() => defaultOpen ?? calls.some(call => isWaiting(call.status)));
  const open = openProp ?? openState;
  const [staggering, setStaggering] = useState(false);
  const touched = useRef(false);
  const wasBusy = useRef(false);

  const running = calls.some(call => call.status === "running");
  const asking = calls.some(call => call.status === "approval");
  const failed = calls.filter(call => call.status === "error").length;
  const active = activeProp ?? running;
  const busy = running || asking || failed > 0 || active;
  const total = calls.reduce((sum, call) => sum + (call.status === "success" || call.status === "error" ? call.durationMs ?? 0 : 0), 0);
  const label = labelProp ?? (asking && !running ? "等待批准" : `工具调用 · ${calls.length} 项`);
  const meta = failed ? `${failed} 项失败` : running || active ? "运行中" : formatDuration(total || undefined);

  const setOpen = (next: boolean, byPerson: boolean) => {
    if (byPerson) touched.current = true;
    if (next && byPerson) setStaggering(true);
    if (openProp === undefined) setOpenState(next);
    onOpenChange?.(next);
  };

  // A call that needs a decision (approval or a failure) opens a closed group, so it is never hidden.
  const attention = calls.filter(call => call.status === "approval" || call.status === "error").map(call => `${call.id}:${call.status}`).join("|");
  const [seenAttention, setSeenAttention] = useState(attention);
  if (attention !== seenAttention) {
    setSeenAttention(attention);
    if (attention && openProp === undefined && !openState) setOpenState(true);
  }

  useEffect(() => { if (busy) wasBusy.current = true; }, [busy]);
  useEffect(() => {
    if (busy || !autoCollapse || !open || touched.current || !wasBusy.current || !calls.length) return;
    const timeout = window.setTimeout(() => {
      wasBusy.current = false;
      if (openProp === undefined) setOpenState(false);
      onOpenChange?.(false);
    }, 450);
    return () => window.clearTimeout(timeout);
  }, [busy, autoCollapse, open, calls.length, openProp, onOpenChange]);

  // Each tool appears once in the stack, in the order it was first used.
  const stack = calls.reduce<ToolCallData["tool"][]>((tools, call) => tools.some(tool => toolKey(tool) === toolKey(call.tool)) ? tools : [...tools, call.tool], []);
  const shown = stack.slice(0, 4);
  const stackWidth = variant === "flush" ? 18 : 20;

  return <GroupContext.Provider value={{ touch: () => { touched.current = true; } }}>
    <div className={cx(styles.root, styles.group, variant === "flush" && styles.groupFlush, className)} data-open={open || undefined}>
      <div className={styles.groupHead}>
        <button type="button" className={styles.groupToggle} aria-expanded={open} aria-controls={`${id}-list`} onClick={() => setOpen(!open, true)}>
          <span className={styles.stack} aria-hidden="true">
            <AnimatePresence initial={false}>
              {shown.map((tool, index) => <motion.span key={toolKey(tool)} className={styles.stackItem} style={{ zIndex: index + 1 }}
                initial={reduced ? { opacity: 0 } : { opacity: 0, scale: .6, width: 0, marginLeft: 0 }}
                animate={{ opacity: 1, scale: 1, width: stackWidth, marginLeft: index ? -4 : 0 }}
                exit={{ opacity: 0, scale: .6, width: 0, marginLeft: 0 }}
                transition={reduced ? { duration: 0 } : { ...motionTokens.spring.morph, opacity: { duration: motionTokens.duration.fast } }}>
                <ToolMark tool={tool} size={12} className={styles.stackMark} />
              </motion.span>)}
            </AnimatePresence>
            {stack.length > shown.length ? <span className={styles.stackMore}>+{stack.length - shown.length}</span> : null}
          </span>
          <TextShimmer active={(running || active) && !asking && !failed} className={styles.groupLabel}>{label}</TextShimmer>
          <span className={styles.groupMeta}>
            <AnimatePresence initial={false} mode="popLayout">
              {meta ? <motion.span key={meta} className={failed ? styles.groupMetaFailed : undefined} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: reduced ? 0 : motionTokens.duration.fast }}>{meta}</motion.span> : null}
            </AnimatePresence>
          </span>
          <ChevronDown size={16} strokeWidth={1.75} className={styles.chevron} aria-hidden="true" />
        </button>
      </div>
      <AnimatePresence initial={false}>
        {open ? <motion.div key="list" id={`${id}-list`} className={styles.listClip} initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={heightTransition(reduced)} onAnimationComplete={() => setStaggering(false)}>
          <div className={styles.calls} role="list">
            <AnimatePresence initial={staggering}>
              {calls.map((call, index) => <motion.div key={call.id} role="listitem" className={styles.item}
                initial={reduced ? { opacity: 0 } : staggering ? { opacity: 0, y: -6 } : { opacity: 0, height: 0 }}
                animate={{ opacity: 1, y: 0, height: "auto" }}
                exit={{ opacity: 0, height: 0 }}
                transition={reduced ? { duration: 0 } : staggering
                  ? { opacity: { duration: motionTokens.duration.standard, delay: index * motionTokens.stagger.item }, y: { ...motionTokens.spring.snappy, delay: index * motionTokens.stagger.item } }
                  : { height: motionTokens.spring.smooth, opacity: { duration: motionTokens.duration.fast, delay: .06 } }}>
                <CallRow call={call} flush renderInput={renderInput} renderOutput={renderOutput}
                  onApprove={onApprove ? () => onApprove(call) : undefined}
                  onDeny={onDeny ? () => onDeny(call) : undefined}
                  onRetry={onRetry ? () => onRetry(call) : undefined} />
              </motion.div>)}
            </AnimatePresence>
          </div>
        </motion.div> : null}
      </AnimatePresence>
    </div>
  </GroupContext.Provider>;
}

export default ToolCall;
