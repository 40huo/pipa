"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode, Ref } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Check, CircleAlert, Pencil, RotateCcw, ShieldCheck, User, Users, X } from "lucide-react";
import { Button } from "../../button/button";
import { DropdownMenu } from "../../dropdown-menu/dropdown-menu";
import { Kbd } from "../../kbd/kbd";
import { TextShimmer } from "../../text-shimmer/text-shimmer";
import { AutoHeight, CodeText, ModelMark, RiskTag, ToolMark, clockLabel, fadeIn, fadeOut, sinceLabel } from "./approval-parts";
import type { ApprovalArgument, ApprovalRequest, ApprovalRule, DecisionOutcome, RuleScope } from "./agent-approvals-data";
import styles from "./agent-approvals.module.css";

export type CardPhase = "idle" | "sending" | "done" | "error" | "auto";
export interface CardState {
  phase: CardPhase;
  outcome?: DecisionOutcome;
  /** The rule Always allow created (done), or the rule that allowed it (auto). */
  rule?: ApprovalRule;
  edited?: boolean;
  message?: string;
}

export interface FocusedRequestProps {
  request: ApprovalRequest;
  state: CardState;
  edits: Record<string, string>;
  now: number | null;
  reduced: boolean;
  workspace: string;
  /** Logo for the workspace-wide option; falls back to a people icon. */
  workspaceMark?: ReactNode;
  demo: boolean;
  /** Wraps the Always allow menu, so the rule chip knows where it takes off. */
  allowRef: Ref<HTMLSpanElement>;
  onEdit: (key: string, value: string) => void;
  onRestore: (key: string) => void;
  onDecide: (outcome: "approved" | "denied") => void;
  onAlwaysAllow: (scope: RuleScope) => void;
}

/** The request on top of the queue, laid out like an inline permission prompt. */
export function FocusedRequest({ request, state, edits, now, reduced, workspace, workspaceMark, demo, allowRef, onEdit, onRestore, onDecide, onAlwaysAllow }: FocusedRequestProps) {
  const titleId = useId();
  const { agent, tool } = request;
  const canAct = state.phase === "idle" || state.phase === "error";

  return <div className={styles.focus} role="group" aria-labelledby={titleId}>
    <div className={styles.focusMeta}>
      <span className={styles.agent}>
        <ModelMark agent={agent} className={styles.agentMark} />
        <span className={styles.agentName}>{agent.name}</span>
        <span className={styles.agentModel}>{agent.model}</span>
        <time className={styles.agentTime} dateTime={request.requestedAt} title={`Asked at ${clockLabel(request.requestedAt)}`} suppressHydrationWarning>{sinceLabel(request.requestedAt, now)}</time>
      </span>
      <RiskTag risk={request.risk} long />
    </div>

    <h3 id={titleId} className={styles.focusTitle}>
      <ToolMark tool={tool} className={styles.titleMark} />
      <span className={styles.titleText}><CodeText text={request.title} /><span className={styles.srOnly}>, asked by {agent.name}</span></span>
    </h3>
    <p className={styles.reason}>{request.reason}</p>

    <dl className={styles.args} aria-label="Arguments">
      {request.args.map(arg => {
        const value = edits[arg.key] ?? arg.value;
        return <ArgRow key={arg.key} arg={arg} value={value} edited={value !== arg.value} disabled={!canAct} onChange={next => onEdit(arg.key, next)} onRestore={() => onRestore(arg.key)} />;
      })}
    </dl>

    <AutoHeight reduced={reduced} className={styles.decisionSlot}>
      <div className={styles.decisionStack}>
        <AnimatePresence initial={false} mode="popLayout">
          <motion.div key={decisionKey(state)} className={styles.decision} initial={{ opacity: 0, y: reduced ? 0 : 2 }} animate={{ opacity: 1, y: 0, transition: reduced ? { duration: 0 } : fadeIn }} exit={{ opacity: 0, transition: reduced ? { duration: 0 } : fadeOut }}>
            <Decision request={request} state={state} reduced={reduced} workspace={workspace} workspaceMark={workspaceMark} demo={demo} allowRef={allowRef} onDecide={onDecide} onAlwaysAllow={onAlwaysAllow} />
          </motion.div>
        </AnimatePresence>
      </div>
    </AutoHeight>
  </div>;
}

const decisionKey = (state: CardState) => state.phase === "idle" ? "idle" : `${state.phase}-${state.outcome ?? ""}-${state.rule ? "rule" : ""}`;

function Decision({ request, state, reduced, workspace, workspaceMark, demo, allowRef, onDecide, onAlwaysAllow }: Pick<FocusedRequestProps, "request" | "state" | "reduced" | "workspace" | "workspaceMark" | "demo" | "allowRef" | "onDecide" | "onAlwaysAllow">) {
  const { agent } = request;
  switch (state.phase) {
    case "sending": return <p className={styles.line}>
      <TextShimmer active={!reduced}>{state.outcome === "denied" ? `Telling ${agent.name} no` : `Sending your approval to ${agent.name}`}</TextShimmer>
    </p>;
    case "done":
      if (state.outcome === "denied") return <p className={styles.line}><X className={styles.lineIcon} data-tone="muted" size={16} strokeWidth={1.75} aria-hidden="true" /><span>Denied<span className={styles.lineNote}>{agent.name} will not run it</span></span></p>;
      if (state.rule) return <p className={styles.line}><ShieldCheck className={styles.lineIcon} data-tone="accent" size={16} strokeWidth={1.75} aria-hidden="true" /><span>Approved<span className={styles.lineNote}>{state.rule.scope === "agent" ? `Always allowed for ${agent.name}` : `Always allowed for any agent in ${workspace}`}</span></span></p>;
      return <p className={styles.line}><Check className={styles.lineIcon} data-tone="success" size={16} strokeWidth={1.75} aria-hidden="true" /><span>{state.edited ? "Approved with your edits" : "Approved"}<span className={styles.lineNote}>{demo ? "Simulated, nothing ran" : `${agent.name} can go ahead`}</span></span></p>;
    case "error": return <div className={styles.errorRow} role="alert">
      <p className={styles.errorText}><CircleAlert className={styles.lineIcon} data-tone="danger" size={16} strokeWidth={1.75} aria-hidden="true" />{state.message ?? "Your decision was not sent. Nothing ran."}</p>
      <span className={styles.actionsEnd}>
        <Button variant="ghost" size="sm" onClick={() => onDecide("denied")}>Deny</Button>
        <Button variant="secondary" size="sm" onClick={() => onDecide(state.outcome === "denied" ? "denied" : "approved")}><RotateCcw size={15} strokeWidth={1.75} aria-hidden="true" />Retry</Button>
      </span>
    </div>;
    default: return <div className={styles.actions}>
      <Button variant="ghost" size="sm" className={styles.deny} onClick={() => onDecide("denied")} aria-keyshortcuts="d">Deny</Button>
      <span className={styles.actionsEnd}>
        <span ref={allowRef} className={styles.allow}>
          <DropdownMenu label="Always allow" items={[
            { label: `For ${agent.name}`, icon: <User size={16} strokeWidth={1.75} />, onSelect: () => onAlwaysAllow("agent") },
            { label: `For any agent in ${workspace}`, icon: workspaceMark ?? <Users size={16} strokeWidth={1.75} />, onSelect: () => onAlwaysAllow("workspace") },
          ]} />
        </span>
        <Button size="sm" className={styles.approve} onClick={() => onDecide("approved")} aria-keyshortcuts="Enter a">Approve<Kbd keys="Enter" size="sm" className={styles.approveKbd} aria-hidden="true" /></Button>
      </span>
    </div>;
  }
}

/** One argument. Editable values read as plain text and turn into a field on click, Enter or Space. */
function ArgRow({ arg, value, edited, disabled, onChange, onRestore }: { arg: ApprovalArgument; value: string; edited: boolean; disabled: boolean; onChange: (value: string) => void; onRestore: () => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const field = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  const fieldId = useId();
  const editable = arg.editable !== false;

  useEffect(() => {
    if (editing) { field.current?.focus(); field.current?.select(); return; }
    if (returnFocus.current) { returnFocus.current = false; trigger.current?.focus(); }
  }, [editing]);

  const start = () => { setDraft(value); setEditing(true); };
  const finish = (save: boolean, refocus: boolean) => {
    const next = draft.trim();
    if (save && next && next !== value) onChange(next);
    returnFocus.current = refocus;
    setEditing(false);
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); finish(false, true); }
    else if (event.key === "Enter" && (!arg.multiline || event.metaKey || event.ctrlKey)) { event.preventDefault(); event.stopPropagation(); finish(true, true); }
  };

  const valueClass = [styles.argValue, arg.mono ? styles.mono : ""].filter(Boolean).join(" ");
  return <div className={styles.argRow} data-edited={edited || undefined}>
    <dt className={styles.argKey}>
      {editing ? <label htmlFor={fieldId}>{arg.label}</label> : arg.label}
      {edited && <span className={styles.srOnly}>, edited</span>}
    </dt>
    <dd className={styles.argCell}>
      {!editable || disabled ? <span className={valueClass} data-static={!editable || undefined}>{value}</span>
        : editing ? (arg.multiline
          ? <textarea ref={field} id={fieldId} className={[valueClass, styles.field].join(" ")} value={draft} rows={2} onChange={event => setDraft(event.target.value)} onKeyDown={onKeyDown} onBlur={() => finish(true, false)} aria-describedby={`${fieldId}-hint`} spellCheck={false} />
          : <input ref={field} id={fieldId} className={[valueClass, styles.field].join(" ")} value={draft} onChange={event => setDraft(event.target.value)} onKeyDown={onKeyDown} onBlur={() => finish(true, false)} aria-describedby={`${fieldId}-hint`} spellCheck={false} autoComplete="off" />)
        : <button ref={trigger} type="button" className={[valueClass, styles.valueButton].join(" ")} onClick={start} aria-label={`${arg.label}: ${value}. Edit`}>
          <span className={styles.valueText}>{value}</span>
          <Pencil className={styles.editIcon} size={13} strokeWidth={1.75} aria-hidden="true" />
        </button>}
      {editing && <span id={`${fieldId}-hint`} className={styles.srOnly}>{arg.multiline ? "Command Enter saves, Escape cancels" : "Enter saves, Escape cancels"}</span>}
    </dd>
    {edited && !editing && !disabled && <button type="button" className={styles.restore} onClick={onRestore} aria-label={`Restore ${arg.label} to the agent's value`} title="Restore the agent's value">
      <RotateCcw size={13} strokeWidth={1.75} aria-hidden="true" />
    </button>}
  </div>;
}
