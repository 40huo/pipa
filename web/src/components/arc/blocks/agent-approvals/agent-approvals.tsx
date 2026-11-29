"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { CheckCheck, ChevronRight, ShieldCheck } from "lucide-react";
import { AnimatedCounter } from "../../animated-counter/animated-counter";
import { Button } from "../../button/button";
import { Kbd } from "../../kbd/kbd";
import { motionTokens } from "../../lib/motion-tokens";
import { NorthwindMark } from "./agent-approvals-marks";
import { FocusedRequest } from "./focused-request";
import type { CardState } from "./focused-request";
import { ResolvedLog, RulesPopover } from "./approval-extras";
import { AutoHeight, ModelMark, RiskTag, Swap, ToolMark, easeOut, fadeOut, glide } from "./approval-parts";
import { DEMO_FAIL_ONCE, DEMO_NOW, demoRequests, demoResolved, demoRules, ruleMatches } from "./agent-approvals-data";
import type { ApprovalDecision, ApprovalRequest, ApprovalRule, ResolvedEntry, RuleChange, RuleScope } from "./agent-approvals-data";
import styles from "./agent-approvals.module.css";

export type { ApprovalAgent, ApprovalArgument, ApprovalDecision, ApprovalRequest, ApprovalRule, ApprovalTool, DecisionOutcome, ModelProvider, ResolvedEntry, RiskLevel, RuleChange, RuleScope, ToolBrand } from "./agent-approvals-data";

export interface AgentApprovalsProps {
  /** Pending tool calls, oldest decision first. Leave unset for the simulated demo. Ids added later join the end of the queue. */
  requests?: ApprovalRequest[];
  /** Always-allow rules that already skip the ask. */
  rules?: ApprovalRule[];
  /** Earlier decisions for the resolved log, newest first. */
  resolved?: ResolvedEntry[];
  /** The person deciding, recorded in the log and in each decision. */
  reviewer?: string;
  /** Workspace name for the workspace-wide Always allow option. */
  workspace?: string;
  /** Workspace logo on that option, drawn at 16px. Defaults to the sample Northwind mark while `workspace` is "Northwind". */
  workspaceMark?: ReactNode;
  title?: string;
  /**
   * Called for every decision, including requests a new rule allowed (outcome "allowed"). Return a promise to hold the
   * request in its sending state; a rejection shows the error with Retry. Without it, delivery is simulated.
   */
  onDecision?: (decision: ApprovalDecision) => void | Promise<unknown>;
  /** Called when Always allow adds a rule or a rule is removed. */
  onRuleChange?: (change: RuleChange) => void;
  className?: string;
}

const idle: CardState = { phase: "idle" };
const actionable = (state?: CardState) => !state || state.phase === "idle" || state.phase === "error";

/** Long enough to read the outcome, short enough to keep the queue moving. */
const SETTLE_MS = 620;
/** How long a request a new rule allowed shows its note before it leaves. */
const AUTO_MS = 1100;
/** The rule chip's flight from Always allow to the Rules button. motion: a cross-block travel path (arc with its own y ease), longer than interface motion on purpose so the eye can follow it. */
const FLIGHT_S = .56;
const easeInOut = [...motionTokens.ease.inOut] as [number, number, number, number];

type Point = { x: number; y: number };
type Flight = { id: string; rule: ApprovalRule; from: Point; to: Point };

const subscribeTick = (callback: () => void) => { const timer = window.setInterval(callback, 15000); return () => window.clearInterval(timer); };
const tickSnapshot = () => Math.floor(Date.now() / 15000) * 15000;
const serverTick = () => null;

/** Wall clock for relative times. The demo runs on its own clock that starts at 14:32 on 20 October 2026. */
function useClock(demo: boolean) {
  const wall = useSyncExternalStore(subscribeTick, tickSnapshot, serverTick);
  const [origin] = useState(() => ({ wall: Date.now(), demo: Date.parse(DEMO_NOW) }));
  const now = wall === null ? null : demo ? origin.demo + Math.max(0, wall - origin.wall) : wall;
  const stamp = useCallback(() => new Date(demo ? origin.demo + (Date.now() - origin.wall) : Date.now()).toISOString(), [demo, origin]);
  return { now, stamp };
}

/** An approval prompt for agents: one tool call in focus, the rest queued below, and rules that skip the ask. */
export function AgentApprovals({ requests, rules: rulesProp, resolved, reviewer = "Emma Collins", workspace = "Northwind", workspaceMark = workspace === "Northwind" ? <NorthwindMark aria-hidden="true" /> : undefined, title = "Approvals", onDecision, onRuleChange, className }: AgentApprovalsProps) {
  const demo = requests === undefined;
  const reduced = !!useReducedMotion();
  const uid = useId();
  const { now, stamp } = useClock(demo);

  const [queue, setQueue] = useState<ApprovalRequest[]>(() => requests ?? demoRequests);
  const [focusId, setFocusId] = useState<string | null>(() => (requests ?? demoRequests)[0]?.id ?? null);
  const [cards, setCards] = useState<Record<string, CardState>>({});
  const [edits, setEdits] = useState<Record<string, Record<string, string>>>({});
  const [rules, setRules] = useState<ApprovalRule[]>(() => rulesProp ?? (demo ? demoRules : []));
  const [log, setLog] = useState<ResolvedEntry[]>(() => resolved ?? (demo ? demoResolved : []));
  const [entry, setEntry] = useState<"swap" | "advance">("swap");
  const [flight, setFlight] = useState<Flight | null>(null);
  const [bump, setBump] = useState(0);
  const [logOpen, setLogOpen] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [message, setMessage] = useState("");
  const [flash, setFlash] = useState<string | null>(null);

  // New request ids from props join the end of the queue; ids already decided stay out.
  const [seenRequests, setSeenRequests] = useState(requests);
  if (requests !== seenRequests) {
    setSeenRequests(requests);
    if (requests) {
      const decided = new Set(log.map(item => item.id));
      const known = new Set(queue.map(item => item.id));
      const added = requests.filter(item => !known.has(item.id) && !decided.has(item.id));
      if (added.length) {
        setQueue([...queue, ...added]);
        if (!focusId) setFocusId(added[0]!.id);
      }
    }
  }

  const root = useRef<HTMLElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const allowRef = useRef<HTMLSpanElement>(null);
  const rulesButton = useRef<HTMLButtonElement>(null);
  const latest = useRef({ queue, cards, edits, focusId, onDecision, onRuleChange });
  useLayoutEffect(() => { latest.current = { queue, cards, edits, focusId, onDecision, onRuleChange }; });
  const timers = useRef(new Set<number>());
  const busy = useRef(new Set<string>());
  const failedOnce = useRef(false);
  const engaged = useRef(false);
  const landing = useRef<(() => void) | null>(null);
  useEffect(() => { const pending = timers.current; return () => { pending.forEach(window.clearTimeout); pending.clear(); }; }, []);

  const later = useCallback((run: () => void, ms: number) => {
    const timer = window.setTimeout(() => { timers.current.delete(timer); run(); }, ms);
    timers.current.add(timer);
  }, []);
  const announce = useCallback((text: string) => setMessage(current => current === text ? `${text} ` : text), []);
  const setCard = useCallback((id: string, state: CardState) => setCards(current => ({ ...current, [id]: state })), []);

  /** When the control that had focus leaves (a decided request, a picked row), focus lands on the request area so shortcuts keep working. */
  const keepFocus = useCallback(() => later(() => {
    const active = document.activeElement;
    if ((!active || active === document.body) && engaged.current) panel.current?.focus({ preventScroll: true });
  }, 150), [later]);

  const argsFor = (request: ApprovalRequest) => {
    const changes = latest.current.edits[request.id] ?? {};
    const args = Object.fromEntries(request.args.map(arg => [arg.key, changes[arg.key] ?? arg.value]));
    return { args, edited: request.args.some(arg => changes[arg.key] !== undefined && changes[arg.key] !== arg.value) };
  };

  const deliver = useCallback((decision: ApprovalDecision, failDemo: boolean) => {
    const handler = latest.current.onDecision;
    if (handler) {
      try { return Promise.resolve(handler(decision)).then(() => undefined); }
      catch (error) { return Promise.reject(error); }
    }
    return new Promise<void>((resolve, reject) => later(() => failDemo ? reject(new Error("timeout")) : resolve(), decision.outcome === "denied" ? 280 : 460));
  }, [later]);

  /** Moves a decided request into the log. If it was in focus, the next waiting request slides up. */
  const settle = useCallback((request: ApprovalRequest, result: Pick<ResolvedEntry, "outcome" | "edited" | "decidedBy" | "decidedAt">) => {
    const { queue: list, cards: states, focusId: focused } = latest.current;
    const index = list.findIndex(item => item.id === request.id);
    if (index < 0) return;
    busy.current.delete(request.id);
    const rest = list.filter(item => item.id !== request.id);
    if (focused === request.id) {
      const order = [...rest.slice(index), ...rest.slice(0, index)];
      const next = order.find(item => actionable(states[item.id]) && !busy.current.has(item.id)) ?? null;
      setEntry("advance");
      setFocusId(next?.id ?? null);
    }
    setQueue(current => current.filter(item => item.id !== request.id));
    setLog(current => [{ id: request.id, agentName: request.agent.name, tool: request.tool, summary: request.summary, ...result }, ...current]);
    keepFocus();
  }, [keepFocus]);

  const decide = useCallback((id: string, outcome: "approved" | "denied") => {
    const request = latest.current.queue.find(item => item.id === id);
    if (!request || !actionable(latest.current.cards[id]) || busy.current.has(id)) return;
    busy.current.add(id);
    const { args, edited } = argsFor(request);
    const decision: ApprovalDecision = { requestId: id, outcome, args, edited, decidedBy: reviewer, decidedAt: stamp() };
    const failDemo = demo && !latest.current.onDecision && outcome === "approved" && id === DEMO_FAIL_ONCE && !failedOnce.current;
    if (failDemo) failedOnce.current = true;
    setCard(id, { phase: "sending", outcome });
    keepFocus();
    deliver(decision, failDemo).then(() => {
      setCard(id, { phase: "done", outcome, edited });
      announce(`${outcome === "approved" ? edited ? "Approved with your edits" : "Approved" : "Denied"}: ${request.agent.name}, ${request.summary}.${demo ? " Simulated, nothing ran." : ""}`);
      later(() => settle(request, { outcome, edited, decidedBy: reviewer, decidedAt: decision.decidedAt }), SETTLE_MS);
    }, (error: unknown) => {
      const text = demo && !latest.current.onDecision
        ? `${request.agent.name} did not answer, so nothing ran. This failure is simulated.`
        : error instanceof Error && error.message ? error.message : `${request.agent.name} did not get your decision. Nothing ran.`;
      busy.current.delete(id);
      setCard(id, { phase: "error", outcome, message: text });
      announce(`Not sent. ${text} Retry or deny.`);
    });
  }, [announce, deliver, demo, keepFocus, later, reviewer, setCard, settle, stamp]);

  const alwaysAllow = useCallback((scope: RuleScope) => {
    const id = latest.current.focusId;
    const request = latest.current.queue.find(item => item.id === id);
    if (!id || !request || !actionable(latest.current.cards[id]) || busy.current.has(id)) return;
    busy.current.add(id);
    const { args, edited } = argsFor(request);
    const decidedAt = stamp();
    const rule: ApprovalRule = {
      id: `rule-${request.tool.id}-${scope === "agent" ? request.agent.id : "all"}-${Date.now().toString(36)}`,
      tool: request.tool, scope, agent: scope === "agent" ? { id: request.agent.id, name: request.agent.name } : undefined,
      createdBy: reviewer, createdAt: decidedAt,
    };
    setCard(id, { phase: "done", outcome: "approved", rule, edited });
    keepFocus();

    // The rule lands in the Rules button, then covers the other waiting requests it matches.
    const land = () => {
      landing.current = null;
      setFlight(null);
      setRules(current => [rule, ...current]);
      setBump(count => count + 1);
      latest.current.onRuleChange?.({ type: "added", rule });
      const { queue: list, cards: states } = latest.current;
      const matches = list.filter(item => item.id !== id && ruleMatches(rule, item) && actionable(states[item.id]) && !busy.current.has(item.id));
      matches.forEach(match => busy.current.add(match.id));
      const who = scope === "agent" ? request.agent.name : `Any agent in ${workspace}`;
      announce(`Rule added: ${who} can ${rule.tool.action.toLowerCase()} without asking.${matches.length ? ` It allowed ${matches.length} waiting ${matches.length === 1 ? "request" : "requests"}.` : ""}`);
      matches.forEach((match, index) => {
        setCard(match.id, { phase: "auto", outcome: "allowed", rule });
        const auto = argsFor(match);
        const at = stamp();
        deliver({ requestId: match.id, outcome: "allowed", args: auto.args, edited: auto.edited, ruleId: rule.id, decidedBy: "Rule", decidedAt: at }, false).then(
          () => later(() => settle(match, { outcome: "allowed", decidedBy: "Rule", decidedAt: at }), AUTO_MS + index * 80),
          () => { busy.current.delete(match.id); setCard(match.id, idle); announce(`The rule matched ${match.summary}, but ${match.agent.name} did not get the approval. It is still waiting.`); },
        );
      });
    };

    const box = root.current?.getBoundingClientRect();
    const center = (node: Element | null): Point | null => {
      const rect = node?.getBoundingClientRect();
      return rect && box ? { x: rect.left - box.left + rect.width / 2, y: rect.top - box.top + rect.height / 2 } : null;
    };
    const from = center(allowRef.current), to = center(rulesButton.current);
    if (reduced || !from || !to) land();
    else { landing.current = land; setFlight({ id: rule.id, rule, from, to }); }

    const started = Date.now();
    deliver({ requestId: id, outcome: "approved", args, edited, ruleId: rule.id, decidedBy: reviewer, decidedAt }, false).then(
      () => later(() => settle(request, { outcome: "approved", edited, decidedBy: reviewer, decidedAt }), Math.max(SETTLE_MS, FLIGHT_S * 1000 + 360 - (Date.now() - started))),
      () => { busy.current.delete(id); setCard(id, { phase: "error", outcome: "approved", message: `The rule is saved, but ${request.agent.name} did not get this approval. Nothing ran.` }); },
    );
  }, [announce, deliver, keepFocus, later, reduced, reviewer, setCard, settle, stamp, workspace]);

  const removeRule = useCallback((rule: ApprovalRule) => {
    setRules(current => current.filter(item => item.id !== rule.id));
    latest.current.onRuleChange?.({ type: "removed", rule });
    const who = rule.scope === "agent" ? rule.agent?.name ?? "This agent" : `Every agent in ${workspace}`;
    announce(`Rule removed. ${who} will ask before ${rule.tool.action.toLowerCase()} again.`);
  }, [announce, workspace]);

  const editArg = useCallback((key: string, value: string) => {
    const id = latest.current.focusId;
    if (!id) return;
    setEdits(current => ({ ...current, [id]: { ...current[id], [key]: value } }));
    const arg = latest.current.queue.find(item => item.id === id)?.args.find(item => item.key === key);
    if (arg) announce(`${arg.label} changed to ${value}. Approve to send the edited value.`);
  }, [announce]);
  const restoreArg = useCallback((key: string) => {
    const id = latest.current.focusId;
    if (!id) return;
    setEdits(current => { const next = { ...current[id] }; delete next[key]; return { ...current, [id]: next }; });
    const arg = latest.current.queue.find(item => item.id === id)?.args.find(item => item.key === key);
    if (arg) announce(`${arg.label} restored to ${arg.value}.`);
  }, [announce]);

  /** Brings a queued request into focus. The request in focus keeps its place in the queue. */
  const select = useCallback((id: string) => {
    const { focusId: current, cards: states } = latest.current;
    if (id === current || (current && !actionable(states[current])) || !actionable(states[id]) || busy.current.has(id)) return;
    setEntry("swap");
    setFocusId(id);
    keepFocus();
  }, [keepFocus]);

  const move = (step: number) => {
    const { queue: list, cards: states, focusId: current } = latest.current;
    const open = list.filter(item => item.id === current || (actionable(states[item.id]) && !busy.current.has(item.id)));
    const index = open.findIndex(item => item.id === current);
    const next = open[Math.max(0, Math.min(open.length - 1, index + step))];
    if (next) select(next.id);
  };

  const reset = () => {
    timers.current.forEach(window.clearTimeout);
    timers.current.clear();
    busy.current.clear();
    failedOnce.current = false;
    landing.current = null;
    setFlight(null);
    setQueue(demoRequests);
    setCards({});
    setEdits({});
    setRules(demoRules);
    setLog(demoResolved);
    setEntry("advance");
    setFocusId(demoRequests[0]?.id ?? null);
    announce("Sample requests restored.");
    keepFocus();
  };

  const press = useCallback((key: string) => { setFlash(key); later(() => setFlash(current => current === key ? null : current), 160); }, [later]);

  /** j and k move through the queue, a or Enter approves, d denies. Quiet while a field, menu or popover has focus. */
  const handleKey = (event: KeyboardEvent | ReactKeyboardEvent) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("input, textarea, select, [contenteditable='true'], [role='menu'], [role='dialog']")) return;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    const id = latest.current.focusId;
    if (key === "j" || key === "k") move(key === "j" ? 1 : -1);
    else if (key === "a" || key === "d") { if (!id) return; decide(id, key === "a" ? "approved" : "denied"); }
    else if (key === "Enter") { if (!id || target?.closest("button, a, [role='button']")) return; decide(id, "approved"); }
    else return;
    event.preventDefault();
    press(key === "Enter" ? "enter" : key);
  };
  const handleKeyRef = useRef(handleKey);
  useLayoutEffect(() => { handleKeyRef.current = handleKey; });

  // Shortcuts also answer after a click inside the card left focus on the page body.
  useEffect(() => {
    const onPointer = (event: PointerEvent) => { engaged.current = !!root.current?.contains(event.target as Node); };
    const onKey = (event: KeyboardEvent) => {
      if (!engaged.current || (document.activeElement && document.activeElement !== document.body)) return;
      handleKeyRef.current(event);
    };
    window.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("pointerdown", onPointer, true); window.removeEventListener("keydown", onKey); };
  }, []);

  const focused = queue.find(item => item.id === focusId) ?? null;
  const rest = queue.filter(item => item.id !== focusId);
  const pending = queue.filter(item => { const phase = cards[item.id]?.phase; return phase !== "done" && phase !== "auto"; }).length;
  const logId = `${uid}-log`;
  const advance = entry === "advance" && !reduced;

  return <section ref={root} className={[styles.root, className].filter(Boolean).join(" ")} aria-labelledby={`${uid}-title`} onKeyDown={handleKey}>
    <header className={styles.header}>
      <h2 id={`${uid}-title`} className={styles.title}>{title}</h2>
      <span className={styles.count}><AnimatedCounter value={pending} /> pending</span>
      <RulesPopover ref={rulesButton} rules={rules} workspace={workspace} reduced={reduced} bump={bump} open={rulesOpen} onOpenChange={setRulesOpen} onRemove={removeRule} />
    </header>

    <div ref={panel} className={styles.focusArea} tabIndex={-1} role="region" aria-label="Request in focus" aria-keyshortcuts="Enter a d j k">
      <AutoHeight reduced={reduced} innerClassName={styles.focusStack}>
        <AnimatePresence initial={false} mode="popLayout">
          <motion.div
            key={focused?.id ?? "empty"}
            className={styles.focusSlide}
            initial={{ opacity: 0, y: reduced ? 0 : advance ? 14 : 3 }}
            animate={{ opacity: 1, y: 0, transition: reduced ? { duration: 0 } : { opacity: { duration: motionTokens.duration.standard, ease: easeOut }, y: advance ? glide : { duration: motionTokens.duration.standard, ease: easeOut } } }}
            exit={{ opacity: 0, y: reduced || !advance ? 0 : -6, transition: reduced ? { duration: 0 } : fadeOut }}
          >
            {focused
              ? <FocusedRequest request={focused} state={cards[focused.id] ?? idle} edits={edits[focused.id] ?? {}} now={now} reduced={reduced} workspace={workspace} workspaceMark={workspaceMark} demo={demo} allowRef={allowRef} onEdit={editArg} onRestore={restoreArg} onDecide={outcome => decide(focused.id, outcome)} onAlwaysAllow={alwaysAllow} />
              : <div className={styles.empty}>
                <CheckCheck className={styles.emptyIcon} size={20} strokeWidth={1.75} aria-hidden="true" />
                <p className={styles.emptyTitle}>All caught up</p>
                <p className={styles.emptyText}>Agents ask here when a tool call needs a person. Rules skip the ask.</p>
                {demo && <Button variant="secondary" size="sm" onClick={reset}>Restore sample requests</Button>}
              </div>}
          </motion.div>
        </AnimatePresence>
      </AutoHeight>
    </div>

    <ul className={styles.queue} aria-label="Waiting requests">
      <AnimatePresence initial={false}>
        {rest.map(request => {
          const auto = cards[request.id]?.phase === "auto";
          return <motion.li key={request.id} className={styles.queueItem} initial={reduced ? { opacity: 0 } : { opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={reduced ? { opacity: 0, transition: { duration: 0 } } : { opacity: 0, height: 0 }} transition={reduced ? { duration: 0 } : { height: glide, opacity: { duration: motionTokens.duration.fast } }}>
            <button type="button" className={styles.row} data-auto={auto || undefined} aria-disabled={auto || undefined} onClick={() => select(request.id)} aria-label={`${request.agent.name}: ${request.summary}. ${auto ? "Allowed by your new rule" : `${request.risk} risk`}`}>
              <span className={styles.rowMarks} aria-hidden="true"><ModelMark agent={request.agent} className={styles.rowMark} /><ToolMark tool={request.tool} className={styles.rowMark} /></span>
              <span className={styles.rowText}><span className={styles.rowSummary}>{request.summary}</span><span className={styles.rowAgent}>{request.agent.name}</span></span>
              <Swap id={auto ? "auto" : "risk"} reduced={reduced} className={styles.rowStatus}>
                {auto ? <span className={styles.allowed}><ShieldCheck size={15} strokeWidth={1.75} aria-hidden="true" /><span>Allowed<span className={styles.wideOnly}> by rule</span></span></span> : <RiskTag risk={request.risk} />}
              </Swap>
            </button>
          </motion.li>;
        })}
      </AnimatePresence>
    </ul>

    <div className={styles.footer}>
      <button type="button" className={styles.logToggle} aria-expanded={logOpen} aria-controls={logId} onClick={() => setLogOpen(open => !open)}>
        <ChevronRight className={styles.chevron} size={16} strokeWidth={1.75} aria-hidden="true" />
        Resolved<span className={styles.dot} aria-hidden="true">·</span><AnimatedCounter value={log.length} />
      </button>
      <span className={styles.hints} aria-hidden="true">
        <span className={styles.hint}><Kbd keys="j" size="sm" pressed={flash === "j"} /><Kbd keys="k" size="sm" pressed={flash === "k"} />Move</span>
        <span className={styles.hint}><Kbd keys="a" size="sm" pressed={flash === "a" || flash === "enter"} />Approve</span>
        <span className={styles.hint}><Kbd keys="d" size="sm" pressed={flash === "d"} />Deny</span>
      </span>
    </div>
    <AnimatePresence initial={false}>
      {logOpen && <motion.div key="log" className={styles.logWrap} initial={reduced ? { opacity: 0 } : { opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={reduced ? { opacity: 0, transition: { duration: 0 } } : { opacity: 0, height: 0 }} transition={reduced ? { duration: 0 } : { height: glide, opacity: { duration: motionTokens.duration.fast } }}>
        <ResolvedLog id={logId} entries={log} reduced={reduced} />
      </motion.div>}
    </AnimatePresence>

    <AnimatePresence>
      {flight && <motion.span
        key={flight.id}
        className={styles.flight}
        aria-hidden="true"
        initial={{ x: flight.from.x, y: flight.from.y, opacity: 0 }}
        animate={{ x: flight.to.x, y: flight.to.y, opacity: [0, 1, 1, 0] }}
        exit={{ opacity: 0, transition: { duration: 0 } }}
        transition={{ x: { duration: FLIGHT_S, ease: easeInOut }, y: { duration: FLIGHT_S, ease: [.3, 0, .2, 1] }, opacity: { duration: FLIGHT_S, times: [0, .16, .8, 1], ease: "linear" } }}
        onAnimationComplete={() => landing.current?.()}
      >
        <span className={styles.chip}><ToolMark tool={flight.rule.tool} className={styles.chipMark} />{flight.rule.tool.action}</span>
      </motion.span>}
    </AnimatePresence>

    <p className={styles.srOnly} role="status" aria-live="polite">{message}</p>
  </section>;
}

export default AgentApprovals;
