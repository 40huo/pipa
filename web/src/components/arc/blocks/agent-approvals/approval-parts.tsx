"use client";

import { useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Bot, ShieldAlert, ShieldCheck, ShieldX, Wrench } from "lucide-react";
import { motionTokens } from "../../lib/motion-tokens";
import { ClaudeMark, GeminiColorMark, GithubMark, GmailMark, LinearMark, OpenaiMark, PostgresqlMark, SentryMark, StripeMark, VercelMark } from "./agent-approvals-marks";
import type { MarkProps } from "./agent-approvals-marks";
import type { ApprovalAgent, ApprovalTool, RiskLevel, ToolBrand } from "./agent-approvals-data";
import styles from "./agent-approvals.module.css";

type Bezier = [number, number, number, number];
export const easeOut = [...motionTokens.ease.enter] as Bezier;
/** Height and position moves: critically damped and quick, so nothing that travels or resizes overshoots. */
export const glide = { ...motionTokens.spring.smooth } as const;
export const fadeIn = { duration: motionTokens.duration.fast, ease: easeOut };
export const fadeOut = { duration: motionTokens.duration.instant, ease: [...motionTokens.ease.standard] as Bezier };

const cx = (...names: (string | false | undefined)[]) => names.filter(Boolean).join(" ");

/** The model's own mark, in its brand color where that reads in both themes. */
export function ModelMark({ agent, className }: { agent: ApprovalAgent; className?: string }) {
  const props = { className: cx(styles.mark, className), "aria-hidden": true } as const;
  if (agent.provider === "anthropic") return <ClaudeMark {...props} data-brand="claude" />;
  if (agent.provider === "openai") return <OpenaiMark {...props} />;
  if (agent.provider === "google") return <GeminiColorMark {...props} />;
  return <Bot {...props} strokeWidth={1.75} />;
}

const toolMarks: Record<ToolBrand, (props: MarkProps) => ReactNode> = {
  vercel: VercelMark, gmail: GmailMark, postgresql: PostgresqlMark, linear: LinearMark, github: GithubMark, sentry: SentryMark, stripe: StripeMark,
};

export function ToolMark({ tool, className }: { tool: ApprovalTool; className?: string }) {
  const Mark = tool.brand ? toolMarks[tool.brand] : undefined;
  if (!Mark) return <Wrench className={cx(styles.mark, className)} strokeWidth={1.75} aria-hidden="true" />;
  return <Mark className={cx(styles.mark, className)} data-brand={tool.brand} aria-hidden={true} />;
}

export const riskLabel = { low: "Low", medium: "Medium", high: "High" } as const;
const riskIcon = { low: ShieldCheck, medium: ShieldAlert, high: ShieldX } as const;

/** Risk is an icon in its status color plus a word, never color alone. */
export function RiskTag({ risk, long = false }: { risk: RiskLevel; long?: boolean }) {
  const Icon = riskIcon[risk];
  return <span className={styles.risk} data-risk={risk}>
    <Icon size={15} strokeWidth={1.75} aria-hidden="true" />
    <span>{riskLabel[risk]}<span className={long ? styles.riskWord : styles.srOnly}> risk</span></span>
  </span>;
}

/** A title with `backticked` spans set in the mono face. */
export function CodeText({ text }: { text: string }) {
  return <>{text.split("`").map((part, index) => index % 2 ? <code key={index} className={styles.code}>{part}</code> : <span key={index}>{part}</span>)}</>;
}
export const plain = (text: string) => text.replace(/`/g, "");

/** One minimal crossfade for a label or icon that changes: the old one fades out fast while the new one fades in. */
export function Swap({ id, children, reduced, className }: { id: string; children: ReactNode; reduced: boolean; className?: string }) {
  return <span className={cx(styles.swap, className)}>
    <AnimatePresence initial={false} mode="popLayout">
      <motion.span key={id} className={styles.swapItem} initial={{ opacity: 0, y: reduced ? 0 : 2 }} animate={{ opacity: 1, y: 0, transition: reduced ? { duration: 0 } : fadeIn }} exit={{ opacity: 0, transition: reduced ? { duration: 0 } : fadeOut }}>
        {children}
      </motion.span>
    </AnimatePresence>
  </span>;
}

/**
 * Follows its content's height on a critically damped spring, so swapping content never resizes in one frame.
 * The 4px inset keeps keyboard focus outlines inside the clip.
 */
export function AutoHeight({ children, reduced, className, innerClassName }: { children: ReactNode; reduced: boolean; className?: string; innerClassName?: string }) {
  const inner = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | "auto">("auto");
  useLayoutEffect(() => {
    const node = inner.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => { if (entry) setHeight(entry.borderBoxSize?.[0]?.blockSize ?? node.offsetHeight); });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return <motion.div className={cx(styles.autoHeight, className)} initial={false} animate={{ height }} transition={reduced ? { duration: 0 } : glide}>
    <div ref={inner} className={cx(styles.autoHeightInner, innerClassName)}>{children}</div>
  </motion.div>;
}

const clockFormat = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
export function clockLabel(iso: string) {
  const time = Date.parse(iso);
  return Number.isNaN(time) ? "" : clockFormat.format(time);
}

/** Minutes since a request arrived, or the clock time once it is older than an hour. */
export function sinceLabel(iso: string, now: number | null) {
  const time = Date.parse(iso);
  if (now === null || Number.isNaN(time)) return clockLabel(iso);
  const minutes = Math.max(0, Math.round((now - time) / 60000));
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  return clockLabel(iso);
}
