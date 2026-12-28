"use client";

import { Fragment, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { AnimatePresence, animate, motion, useMotionValue, useReducedMotion } from "motion/react";
import type { AnimationPlaybackControls, Transition } from "motion/react";
import { Check, ChevronDown, CircleAlert, Square } from "lucide-react";
import { CopyButton } from "../copy-button/copy-button";
import { TextShimmer } from "../text-shimmer/text-shimmer";
import { motionTokens } from "../lib/motion-tokens";
import styles from "./reasoning-block.module.css";

export type ReasoningStatus = "thinking" | "done" | "stopped" | "error";

interface ReasoningStep {
  title?: string;
  text: string;
}

interface ReasoningBlockProps {
  reasoning: string;
  status: ReasoningStatus;
  seconds?: number;
  model: { name: string; mark: ReactNode };
  error?: string;
  variant?: "card" | "plain";
}

const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(" ");

function formatThinkingTime(seconds: number) {
  const total = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(total / 60);
  return minutes ? `${minutes} 分 ${total % 60} 秒` : `${total}s`;
}

const headingLine = /^(?:\*\*(.+?)\*\*:?|#{1,4}\s+(.+))\s*$/;
// 标题可能跨越多个增量，先展示已到达的文字，避免闪出半截加粗标记。
const partialHeading = /^\*\*([^*\n]*)\*?$/;

function parseReasoning(reasoning: string, thinking: boolean): ReasoningStep[] {
  const steps: ReasoningStep[] = [];
  const blocks = reasoning.replace(/\r\n/g, "\n").split(/\n{2,}/);
  blocks.forEach((raw, index) => {
    const block = raw.trim();
    if (!block) return;
    const [first, ...rest] = block.split("\n");
    const match = first.match(headingLine) ?? (thinking && index === blocks.length - 1 && !rest.length ? first.match(partialHeading) : null);
    if (match) {
      steps.push({ title: (match[1] ?? match[2] ?? "").trim(), text: rest.join("\n").trim() });
      return;
    }
    const last = steps[steps.length - 1];
    if (last) last.text = last.text ? `${last.text}\n\n${block}` : block;
    else steps.push({ text: block });
  });
  return steps;
}

const reasoningText = (steps: ReasoningStep[]) => steps.map(step => [step.title, step.text].filter(Boolean).join("\n")).join("\n\n");
const paragraphs = (text: string) => text ? text.split(/\n{2,}/) : [];

// 用临界阻尼展开高度，避免聊天列表滚动时出现回弹。
const heightSpring = { ...motionTokens.spring.snappy } as const;
const fold = (reduced: boolean): Transition => reduced ? { duration: 0 } : {
  height: heightSpring,
  opacity: { duration: motionTokens.duration.fast, ease: [...motionTokens.ease.standard] },
};
const swapIn = { duration: motionTokens.duration.fast, ease: [...motionTokens.ease.enter] } as const;
const swapOut = { duration: motionTokens.duration.instant, ease: [...motionTokens.ease.standard] } as const;

// 每个新增片段只淡入一次，让已经显示的文字保持稳定。
function StreamText({ text, live, enter = false }: { text: string; live: boolean; enter?: boolean }) {
  const [state, setState] = useState(() => ({ text, cuts: [{ at: 0, fade: live && enter }] }));
  let current = state;
  if (state.text !== text) {
    const grew = live && text.length > state.text.length && text.startsWith(state.text);
    current = grew ? { text, cuts: [...state.cuts, { at: state.text.length, fade: true }] } : { text, cuts: [{ at: 0, fade: live && !state.text }] };
    setState(current);
  }
  return <>{current.cuts.map((cut, i) => {
    const slice = text.slice(cut.at, current.cuts[i + 1]?.at ?? text.length);
    return cut.fade ? <span key={i} className={styles.chunk}>{slice}</span> : <Fragment key={i}>{slice}</Fragment>;
  })}</>;
}

// 预览始终占两行。文字超过窗口时从下方跟随最新内容，避免正文随着增量挪动。
function LiveTail({ text, reduced }: { text: string; reduced: boolean }) {
  const slot = useRef<HTMLDivElement>(null);
  const tail = useRef<HTMLDivElement>(null);
  const y = useMotionValue(0);
  const [overflowing, setOverflowing] = useState(false);
  useEffect(() => {
    const box = slot.current, content = tail.current;
    if (!box || !content || typeof ResizeObserver === "undefined") return;
    let overflow = Math.max(0, content.offsetHeight - box.clientHeight);
    let width = content.offsetWidth;
    let controls: AnimationPlaybackControls | undefined;
    const observer = new ResizeObserver(() => {
      const next = Math.max(0, content.offsetHeight - box.clientHeight);
      const resized = content.offsetWidth !== width;
      width = content.offsetWidth;
      const shift = next - overflow;
      overflow = next;
      setOverflowing(next > 0);
      if (shift <= 0 || reduced || resized) return;
      controls?.stop();
      y.jump(y.get() + shift);
      // 在绘制前抵消新一行带来的位移，再平滑滚到末尾。
      content.style.transform = `translateY(${y.get()}px)`;
      controls = animate(y, 0, { ...motionTokens.spring.snappy });
    });
    observer.observe(content);
    return () => { observer.disconnect(); controls?.stop(); };
  }, [reduced, y]);
  return <div ref={slot} className={styles.liveSlot} data-overflow={overflowing || undefined}>
    <motion.div ref={tail} className={styles.liveTail} style={{ y }}><StreamText text={text} live /></motion.div>
  </div>;
}

function Counter({ seconds, reduced }: { seconds: number; reduced: boolean }) {
  const label = formatThinkingTime(seconds);
  return <span className={styles.counter} aria-hidden="true">
    <AnimatePresence initial={false}>
      <motion.span key={label} className={styles.counterValue}
        initial={reduced ? { opacity: 0 } : { opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0, transition: reduced ? { duration: 0 } : swapIn }}
        exit={reduced ? { opacity: 0, transition: { duration: 0 } } : { opacity: 0, y: -4, transition: swapOut }}>{label}</motion.span>
    </AnimatePresence>
  </span>;
}

function useThinkingSeconds(status: ReasoningStatus, seconds: number | undefined) {
  const [run, setRun] = useState<{ status: ReasoningStatus; elapsed?: number }>({ status, elapsed: status === "thinking" ? 0 : undefined });
  let current = run;
  if (run.status !== status) {
    current = { status, elapsed: status === "thinking" ? 0 : run.elapsed };
    setRun(current);
  }
  useEffect(() => {
    if (seconds !== undefined || status !== "thinking") return;
    const start = performance.now();
    const id = window.setInterval(() => {
      const elapsed = Math.floor((performance.now() - start) / 1000);
      setRun(prev => prev.elapsed === elapsed ? prev : { ...prev, elapsed });
    }, 250);
    return () => window.clearInterval(id);
  }, [status, seconds]);
  return seconds ?? current.elapsed;
}

// 源自 UIArc Pro Reasoning Block。对话提供模型图标和真实的思考增量。
export function ReasoningBlock({ reasoning, status, seconds: secondsProp, model, error, variant = "card" }: ReasoningBlockProps) {
  const reduced = useReducedMotion() ?? false;
  const id = useId();
  const labelId = `${id}-label`;
  const panelId = `${id}-panel`;
  const thinking = status === "thinking";
  const seconds = useThinkingSeconds(status, secondsProp);
  const steps = useMemo(() => parseReasoning(reasoning, thinking), [reasoning, thinking]);
  const [open, setOpen] = useState(false);
  const expandable = steps.some(step => step.title || step.text);

  const current = steps[steps.length - 1];
  const tailText = current ? current.text || current.title || "" : "";
  const showTail = thinking && !open && Boolean(tailText);

  const duration = seconds === undefined ? undefined : formatThinkingTime(Math.max(1, seconds));
  const settledLabel = status === "done"
    ? duration ? `思考了 ${duration}` : "思考过程"
    : status === "stopped" ? duration ? `思考了 ${duration} 后停止` : "已停止思考" : "思考中断";
  const label = thinking
    ? <><TextShimmer className={styles.shimmer}>思考中</TextShimmer>{seconds !== undefined && <Counter seconds={seconds} reduced={reduced} />}</>
    : <span className={styles.labelText}>{settledLabel}</span>;
  const announce = thinking ? `${model.name} 正在思考` : settledLabel;

  return <div role="group" aria-label={`${model.name} 的思考过程`} className={styles.root} data-variant={variant} data-status={status} data-open={open || undefined}>
    <div className={styles.top}>
      {expandable ? <button type="button" className={styles.toggle} aria-expanded={open} aria-controls={open ? panelId : undefined} aria-labelledby={labelId} onClick={() => setOpen(!open)} /> : null}
      <div className={styles.head}>
        <span className={styles.mark} aria-hidden="true">{model.mark}</span>
        <span className={styles.label} id={labelId}>
          <AnimatePresence initial={false} mode="popLayout">
            <motion.span key={status} className={styles.labelInner}
              initial={{ opacity: 0, y: reduced ? 0 : 2 }} animate={{ opacity: 1, y: 0, transition: reduced ? { duration: 0 } : swapIn }}
              exit={{ opacity: 0, transition: reduced ? { duration: 0 } : swapOut }}>{label}</motion.span>
          </AnimatePresence>
        </span>
        {expandable ? <ChevronDown className={styles.chevron} size={16} strokeWidth={1.75} aria-hidden="true" /> : <span aria-hidden="true" />}
      </div>
      {showTail && <div className={styles.liveClip} aria-hidden="true">
        <div className={styles.live}>
          <AnimatePresence initial={false}>
            <motion.div key={steps.length} className={styles.liveLayer}
              initial={{ opacity: 0 }} animate={{ opacity: 1, transition: reduced ? { duration: 0 } : swapIn }} exit={{ opacity: 0, transition: reduced ? { duration: 0 } : swapOut }}>
              <LiveTail text={tailText} reduced={reduced} />
            </motion.div>
          </AnimatePresence>
        </div>
      </div>}
    </div>

    <AnimatePresence initial={false}>
      {open && expandable ? <motion.div key="panel" id={panelId} role="region" aria-labelledby={labelId} aria-busy={thinking || undefined} className={styles.panelClip}
        initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0, transition: reduced ? { duration: 0 } : { height: heightSpring, opacity: swapOut } }} transition={fold(reduced)}>
        <Thoughts steps={steps} status={status} error={error} reduced={reduced} />
      </motion.div> : null}
    </AnimatePresence>

    <span className={styles.srOnly} role="status" aria-live="polite">{announce}</span>
  </div>;
}

// 面板展开时已有内容随面板出现，只有后续增量单独淡入。
function Thoughts({ steps, status, error, reduced }: { steps: ReasoningStep[]; status: ReasoningStatus; error?: string; reduced: boolean }) {
  const thinking = status === "thinking";
  const [opened] = useState(() => steps.map(step => paragraphs(step.text).length));
  return <div className={styles.panel}>
    <ol className={styles.steps}>
      {steps.map((step, i) => {
        const isCurrent = thinking && i === steps.length - 1;
        const fresh = thinking && i >= opened.length;
        return <li key={i} className={styles.step} data-current={isCurrent || undefined}>
          <span className={cx(styles.dot, fresh && styles.chunk)} aria-hidden="true" />
          {step.title ? <h4 className={cx(styles.stepTitle, fresh && styles.chunk)}>{step.title}</h4> : null}
          {paragraphs(step.text).map((text, p) => <p key={p} className={styles.para}><StreamText text={text} live={thinking} enter={fresh || p >= (opened[i] ?? 0)} /></p>)}
        </li>;
      })}
    </ol>
    <AnimatePresence initial={false}>
      {!thinking ? <motion.div key={status} className={styles.foot} data-status={status} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={reduced ? { duration: 0 } : swapIn}>
        <span className={styles.footIcon} aria-hidden="true">
          {status === "done" ? <Check size={14} strokeWidth={2} /> : status === "stopped" ? <Square size={9} strokeWidth={0} fill="currentColor" /> : <CircleAlert size={14} strokeWidth={1.75} />}
        </span>
        <span className={styles.footText}>{status === "done" ? "思考结束" : status === "stopped" ? "思考已停止" : error ?? "思考未完成。"}</span>
        <CopyButton value={reasoningText(steps)} label="复制思考过程" iconOnly variant="plain" className={styles.copy} />
      </motion.div> : null}
    </AnimatePresence>
  </div>;
}
