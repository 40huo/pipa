"use client";

import { forwardRef, useRef } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Check, ShieldCheck, X } from "lucide-react";
import { AnimatedCounter } from "../../animated-counter/animated-counter";
import { Popover, PopoverContent, PopoverTrigger } from "../../popover/popover";
import { AutoHeight, ToolMark, clockLabel, glide } from "./approval-parts";
import type { ApprovalRule, ResolvedEntry } from "./agent-approvals-data";
import styles from "./agent-approvals.module.css";
import { motionTokens } from "../../lib/motion-tokens";

interface RulesPopoverProps {
  rules: ApprovalRule[];
  workspace: string;
  reduced: boolean;
  /** Changes when a new rule lands, to replay the button's short highlight. */
  bump: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRemove: (rule: ApprovalRule) => void;
}

/** The quiet Rules button and the popover listing every always-allow rule. */
export const RulesPopover = forwardRef<HTMLButtonElement, RulesPopoverProps>(function RulesPopover({ rules, workspace, reduced, bump, open, onOpenChange, onRemove }, ref) {
  const list = useRef<HTMLUListElement>(null);

  /** Keeps keyboard focus in the popover when the focused remove button leaves. */
  const remove = (rule: ApprovalRule, index: number) => {
    const buttons = Array.from(list.current?.querySelectorAll<HTMLButtonElement>("[data-remove]") ?? []);
    const hadFocus = buttons[index] === document.activeElement;
    onRemove(rule);
    if (!hadFocus) return;
    const next = buttons[index + 1] ?? buttons[index - 1];
    if (next) next.focus();
    else list.current?.closest<HTMLElement>("[data-rules-panel]")?.focus();
  };

  return <Popover open={open} onOpenChange={onOpenChange}>
    <PopoverTrigger ref={ref} className={styles.rulesButton} aria-label={`Rules, ${rules.length}`}>
      {bump > 0 && <span key={bump} className={styles.rulesFlash} data-reduced={reduced || undefined} aria-hidden="true" />}
      <span className={styles.rulesLabel} aria-hidden="true">Rules<span className={styles.dot}>·</span><AnimatedCounter value={rules.length} /></span>
    </PopoverTrigger>
    <PopoverContent align="end" className={styles.rulesPanel} data-rules-panel="" tabIndex={-1} aria-label="Always allow rules">
      <p className={styles.panelTitle}>Always allowed</p>
      <AutoHeight reduced={reduced}>
        {rules.length === 0 && <p className={styles.panelEmpty}>No rules yet. Choose Always allow on a request to skip the ask next time.</p>}
        <ul ref={list} className={styles.ruleList}>
          <AnimatePresence initial={false}>
            {rules.map((rule, index) => <motion.li key={rule.id} className={styles.ruleItem} initial={reduced ? { opacity: 0 } : { opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={reduced ? { opacity: 0 } : { opacity: 0, height: 0 }} transition={reduced ? { duration: 0 } : { height: glide, opacity: { duration: motionTokens.duration.fast } }}>
              <div className={styles.rule}>
                <ToolMark tool={rule.tool} className={styles.ruleMark} />
                <span className={styles.ruleText}>
                  <span className={styles.ruleAction}>{rule.tool.action}</span>
                  <span className={styles.ruleScope} title={rule.createdBy ? `Added by ${rule.createdBy}` : undefined}>{rule.scope === "agent" ? `${rule.agent?.name ?? "One agent"} only` : `Any agent in ${workspace}`}</span>
                </span>
                <button type="button" className={styles.iconButton} data-remove="" onClick={() => remove(rule, index)} aria-label={`Remove rule: ${rule.tool.action}, ${rule.scope === "agent" ? rule.agent?.name ?? "one agent" : "any agent"}`}>
                  <X size={15} strokeWidth={1.75} aria-hidden="true" />
                </button>
              </div>
            </motion.li>)}
          </AnimatePresence>
        </ul>
      </AutoHeight>
    </PopoverContent>
  </Popover>;
});

const outcomeCopy = { approved: "Approved", denied: "Denied", allowed: "Allowed by rule" } as const;
const OutcomeIcon = { approved: Check, denied: X, allowed: ShieldCheck } as const;

/** Decisions, newest first: what was asked, the outcome as an icon and a word, who decided and when. */
export function ResolvedLog({ entries, reduced, id }: { entries: ResolvedEntry[]; reduced: boolean; id: string }) {
  return <ul id={id} className={styles.log} aria-label="Resolved requests">
    <AnimatePresence initial={false}>
      {entries.map(entry => {
        const Icon = OutcomeIcon[entry.outcome];
        return <motion.li key={entry.id} className={styles.logItem} initial={reduced ? { opacity: 0 } : { opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} transition={reduced ? { duration: 0 } : { height: glide, opacity: { duration: motionTokens.duration.fast } }}>
          <div className={styles.logRow}>
            <ToolMark tool={entry.tool} className={styles.logMark} />
            <span className={styles.logText}>
              <span className={styles.logSummary} title={entry.summary}>{entry.summary}</span>
              <span className={styles.logMeta}>
                <span className={styles.logOutcome} data-outcome={entry.outcome}><Icon size={14} strokeWidth={1.75} aria-hidden="true" />{outcomeCopy[entry.outcome]}{entry.edited ? " with edits" : ""}</span>
                <span>{entry.decidedBy === "Rule" ? entry.agentName : `by ${entry.decidedBy}`}</span>
              </span>
            </span>
            <time className={styles.logTime} dateTime={entry.decidedAt}>{clockLabel(entry.decidedAt)}</time>
          </div>
        </motion.li>;
      })}
    </AnimatePresence>
  </ul>;
}
