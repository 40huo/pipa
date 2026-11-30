"use client";

import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { AnimatePresence, LayoutGroup, MotionConfig, motion, useMotionValue, useReducedMotion, useSpring } from "motion/react";
import type { Transition } from "motion/react";
import { AlertTriangle, Check, CircleUserRound, Link2, Plus, Tag, X } from "lucide-react";
import { motionTokens } from "../../lib/motion-tokens";
import { AnimatedCounter } from "../../animated-counter/animated-counter";
import { Avatar } from "../../avatar/avatar";
import { Badge } from "../../badge/badge";
import { Button } from "../../button/button";
import { Kbd } from "../../kbd/kbd";
import { Popover, PopoverContent, PopoverTrigger } from "../../popover/popover";
import { SearchField } from "../../search-field/search-field";
import SegmentedControl from "../../segmented-control/segmented-control";
import { Tooltip } from "../../tooltip/tooltip";
import { ScreenShellButton, useScreenShell } from "../../screen-shell/screen-shell";
import type { ScreenShellHeader } from "../../screen-shell/screen-shell";
import type { KanbanCard, KanbanColumn, KanbanLabel, KanbanPerson, KanbanPriority, KanbanStatusKind } from "./kanban-board-data";
import styles from "./kanban-board.module.css";

// UIArc Pro Kanban Board，保留原版卡片、筛选、滚动与拖动动效。
export type { KanbanCard, KanbanColumn, KanbanLabel, KanbanPerson, KanbanStatusKind } from "./kanban-board-data";
export type KanbanGroupBy = "status" | "assignee";

interface KanbanBoardProps {
  columns: KanbanColumn[];
  people: KanbanPerson[];
  cards: KanbanCard[];
  labels: KanbanLabel[];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onMove: (id: string, from: string, to: string) => void;
  canMove: (id: string) => boolean;
  onNew: () => void;
  renderDetails: (id: string) => ReactNode;
  renderShell: (header: ScreenShellHeader, board: ReactNode) => ReactNode;
}

interface DragState { id: string; cell: string; index: number; width: number; height: number; origin: { cell: string; index: number }; dropping: boolean }
interface Pending { id: string; x: number; y: number; pointerId: number; touch: boolean; element: HTMLElement; armed: boolean; timer?: number }
interface Filters { query: string; statuses: string[]; priorities: string[]; assignees: string[] }

const EMPTY_FILTERS: Filters = { query: "", statuses: [], priorities: [], assignees: [] };
const SEP = "|";
const PRIORITIES: { id: KanbanPriority; label: string }[] = [
  { id: "urgent", label: "紧急" }, { id: "high", label: "高" }, { id: "medium", label: "中" }, { id: "low", label: "低" }, { id: "none", label: "未设优先级" },
];
const GROUPS = [{ value: "status", label: "按状态" }, { value: "assignee", label: "按角色" }];

const cellKey = (column: string, lane?: string) => lane ? `${lane}${SEP}${column}` : column;
const parseCell = (key: string) => { const at = key.indexOf(SEP); return at < 0 ? { column: key, lane: undefined } : { lane: key.slice(0, at), column: key.slice(at + 1) }; };
const cx = (...names: (string | false | undefined | null)[]) => names.filter(Boolean).join(" ");
const inCell = (card: KanbanCard, key: string) => { const { column, lane } = parseCell(key); return card.column === column && (!lane || card.assignee === lane); };
const toneVar = (tone?: KanbanLabel["tone"]) => ({ "--kb-tone": tone ? `var(--tone-${tone})` : "var(--text-muted)" }) as CSSProperties;
const typing = (target: EventTarget | null) => target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
const kindOf = (column: KanbanColumn | undefined, index: number, total: number): KanbanStatusKind => column?.kind ?? (index === total - 1 ? "done" : index === 0 ? "unstarted" : "started");

/* ------------------------------------------------------------------------------------------------------------------
 * Small marks
 * ---------------------------------------------------------------------------------------------------------------- */

/** Arc's animated counter at the surrounding text size: digits roll to the new count and a new digit opens its own column. */
function Count({ value }: { value: number }) {
  return <span className={styles.count}><AnimatedCounter value={value} /></span>;
}

/** Arc's Avatar at the board's sizes. The name is always written beside it or in the card's label, so it is hidden from assistive tech. */
function Face({ person, size = 20 }: { person?: KanbanPerson; size?: number }) {
  if (!person) return <span className={cx(styles.face, styles.faceEmpty)} style={{ width: size, height: size }} aria-hidden="true" />;
  return <Avatar name={person.name} src={person.avatar} size="sm" className={styles.face} style={{ width: size, height: size }} aria-hidden="true" />;
}

/** A label's own icon in its tone, so labels read by shape and colour instead of a dot. */
function LabelIcon({ label, size = 12 }: { label: KanbanLabel; size?: number }) {
  const Icon = label.icon ?? Tag;
  return <Icon size={size} strokeWidth={1.75} className={styles.toneIcon} style={toneVar(label.tone)} />;
}

/** One label as an Arc badge: a neutral chip with the label's icon in its tone. */
function LabelBadge({ label }: { label: KanbanLabel }) {
  return <Badge size="sm" className={styles.labelBadge} icon={<LabelIcon label={label} />}>{label.name}</Badge>;
}

function PriorityIcon({ value = "none" }: { value?: KanbanPriority }) {
  if (value === "urgent") return <svg className={styles.priority} data-priority="urgent" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
    <rect x="1.5" y="1.5" width="13" height="13" rx="3.5" fill="currentColor" />
    <path d="M8 4.6v4.1M8 11.2v.2" fill="none" stroke="var(--background)" strokeWidth="1.8" strokeLinecap="round" />
  </svg>;
  if (value === "none") return <svg className={styles.priority} data-priority="none" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
    <path d="M2.8 8h1.6M7.2 8h1.6M11.6 8h1.6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
  </svg>;
  const level = value === "high" ? 3 : value === "medium" ? 2 : 1;
  return <svg className={styles.priority} data-priority={value} viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
    {[0, 1, 2].map(index => <rect key={index} x={2.25 + index * 4.25} y={14 - (4 + index * 3)} width="3" height={4 + index * 3} rx="1" fill="currentColor" opacity={index < level ? 1 : .26} />)}
  </svg>;
}

function StatusIcon({ kind, size = 14 }: { kind: KanbanStatusKind; size?: number }) {
  return <svg className={styles.status} data-kind={kind} viewBox="0 0 16 16" width={size} height={size} aria-hidden="true">
    {kind === "done"
      ? <><circle cx="8" cy="8" r="6.75" fill="currentColor" /><path d="M5.2 8.2l1.9 1.9 3.7-4" fill="none" stroke="var(--background)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></>
      : kind === "blocked"
        ? <><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M6.4 5.4v5.2M9.6 5.4v5.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></>
        : kind === "failed"
          ? <><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></>
          : <>
            <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray={kind === "backlog" ? "2.2 2.1" : undefined} />
            {kind === "started" && <path d="M8 4.6a3.4 3.4 0 0 1 0 6.8z" fill="currentColor" />}
            {kind === "review" && <path d="M8 4.6a3.4 3.4 0 1 1-3.4 3.4H8z" fill="currentColor" />}
          </>}
  </svg>;
}

/* ------------------------------------------------------------------------------------------------------------------
 * Picker: a listbox inside Arc's Popover. The trigger anchors it, so it answers a press with colour only.
 * ---------------------------------------------------------------------------------------------------------------- */

interface PickerOption { id: string; label: string; icon?: ReactNode; hint?: string }
interface PickerProps {
  label: string;
  options: PickerOption[];
  value: string[];
  multiple?: boolean;
  onChange: (value: string[]) => void;
  className?: string;
  align?: "start" | "end";
  active?: boolean;
  disabled?: boolean;
  children: ReactNode;
}

function Picker({ label, options, value, multiple, onChange, className, align = "start", active: highlighted, disabled, children }: PickerProps) {
  const id = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState(0);

  const onOpenChange = (next: boolean) => {
    if (next) setCursor(Math.max(0, options.findIndex(option => value.includes(option.id))));
    setOpen(next);
  };
  const choose = (optionId: string) => {
    if (multiple) { onChange(value.includes(optionId) ? value.filter(item => item !== optionId) : [...value, optionId]); return; }
    onChange([optionId]);
    setOpen(false);
  };

  const onKeyDown = (event: ReactKeyboardEvent) => {
    // The keyboard highlight lands instantly; only the pointer gets a fill on hover. Escape and Tab belong to the popover.
    if (event.key === "ArrowDown") { event.preventDefault(); setCursor(index => (index + 1) % options.length); }
    else if (event.key === "ArrowUp") { event.preventDefault(); setCursor(index => (index - 1 + options.length) % options.length); }
    else if (event.key === "Home") { event.preventDefault(); setCursor(0); }
    else if (event.key === "End") { event.preventDefault(); setCursor(options.length - 1); }
    else if (event.key === "Enter" || event.key === " ") { event.preventDefault(); const option = options[cursor]; if (option) choose(option.id); }
    else if (event.key === "Tab") setOpen(false);
  };

  return <Popover open={open} onOpenChange={onOpenChange}>
    <PopoverTrigger className={className} disabled={disabled} aria-label={label} aria-haspopup="listbox" data-active={highlighted || undefined}
      onKeyDown={event => { if (event.key === "ArrowDown" && !open) { event.preventDefault(); onOpenChange(true); } }}>
      {children}
    </PopoverTrigger>
    <PopoverContent ref={listRef} id={id} align={align} className={styles.menu} role="listbox" tabIndex={-1} aria-label={label} aria-multiselectable={multiple || undefined}
      aria-activedescendant={`${id}-${cursor}`} data-kb-picker="" onKeyDown={onKeyDown}
      onOpenAutoFocus={event => { event.preventDefault(); listRef.current?.focus({ preventScroll: true }); }}>
      {options.map((option, index) => {
        const selected = value.includes(option.id);
        return <div key={option.id} id={`${id}-${index}`} role="option" aria-selected={selected} className={styles.option} data-cursor={index === cursor || undefined}
          onPointerMove={() => { if (cursor !== index) setCursor(index); }} onClick={() => choose(option.id)}>
          {multiple && <span className={styles.optionBox} data-on={selected || undefined} aria-hidden="true"><Check size={11} strokeWidth={2.4} /></span>}
          {option.icon && <span className={styles.optionIcon}>{option.icon}</span>}
          <span className={styles.optionLabel}>{option.label}</span>
          {option.hint && <span className={styles.optionHint}>{option.hint}</span>}
          {!multiple && selected && <Check size={16} strokeWidth={1.75} className={styles.optionCheck} aria-hidden="true" />}
        </div>;
      })}
    </PopoverContent>
  </Popover>;
}

export function KanbanStatusPicker({ columns, value, onChange, disabled }: {
  columns: KanbanColumn[];
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const index = columns.findIndex(column => column.id === value);
  const column = columns[index];
  const options = columns.map((item, itemIndex) => ({
    id: item.id, label: item.name, icon: <StatusIcon kind={kindOf(item, itemIndex, columns.length)} />,
  }));
  const name = column?.name ?? (value || "未设状态");
  return <Picker label={"状态：" + name} className={styles.propButton} value={[value]} options={options}
    onChange={([next]) => onChange(next)} disabled={disabled}>
    <StatusIcon kind={kindOf(column, index, columns.length)} />{name}
  </Picker>;
}

/* ------------------------------------------------------------------------------------------------------------------
 * Card
 * ---------------------------------------------------------------------------------------------------------------- */

interface CardViewProps { card: KanbanCard; person?: KanbanPerson; labels: KanbanLabel[]; selected?: boolean }
const CardView = memo(function CardView({ card, person, labels, selected }: CardViewProps) {
  const priority = PRIORITIES.find(item => item.id === (card.priority ?? "none"));
  return <div className={styles.cardInner} data-selected={selected || undefined}>
    <div className={styles.cardTop}>
      <span className={styles.cardId}>{card.id}</span>
      {card.running && <span className={styles.runningPulse} title="Worker 执行中" aria-hidden="true" />}
      {person && person.id !== "unassigned" && <span className={styles.roleChip} title={person.name}>{person.name}</span>}
    </div>
    <p className={styles.cardTitle}>{card.title}</p>
    <div className={styles.cardMeta}>
      <span className={styles.cardPriority} title={priority?.label}><PriorityIcon value={card.priority} /></span>
      {labels.map(label => <LabelBadge key={label.id} label={label} />)}
      {card.blockedCount ? <span className={styles.blockedChip}>等待 {card.blockedCount}</span> : null}
      {card.planned ? <span className={styles.stats}>{card.planned}</span> : null}
    </div>
  </div>;
});

/* ------------------------------------------------------------------------------------------------------------------
 * Edge fades: any element with a fade class gets data attributes for the edges that cut content off.
 * ---------------------------------------------------------------------------------------------------------------- */

function updateFade(element: HTMLElement) {
  const axes = element.dataset.fade ?? "";
  if (axes.includes("x")) {
    element.toggleAttribute("data-fl", element.scrollLeft > 1);
    element.toggleAttribute("data-fr", element.scrollLeft + element.clientWidth < element.scrollWidth - 1);
  }
  if (axes.includes("y")) {
    element.toggleAttribute("data-ft", element.scrollTop > 1);
    element.toggleAttribute("data-fb", element.scrollTop + element.clientHeight < element.scrollHeight - 1);
  }
}

/* ------------------------------------------------------------------------------------------------------------------
 * Board screen
 * ---------------------------------------------------------------------------------------------------------------- */

export function KanbanBoard({ columns, people, cards, labels: labelList, selectedId: openId, onSelect, onMove, canMove, onNew, renderDetails, renderShell }: KanbanBoardProps) {
  const uid = useId();
  const reduced = useReducedMotion() ?? false;
  const cardsRef = useRef(cards);
  useLayoutEffect(() => { cardsRef.current = cards; });
  const [groupBy, setGroupBy] = useState<KanbanGroupBy>("status");
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const [drag, setDragState] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const setDrag = (next: DragState | null) => { dragRef.current = next; setDragState(next); };
  const [generation, setGeneration] = useState<Record<string, number>>({});
  const [focusId, setFocusId] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [copied, setCopied] = useState<"ok" | "error" | null>(null);
  const [instant, setInstant] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const regionRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const pending = useRef<Pending | null>(null);
  const pointer = useRef({ x: 0, y: 0 });
  const grab = useRef({ x: 0, y: 0 });
  const velocity = useRef({ x: 0, y: 0, t: 0, px: 0, py: 0 });
  const suppressClick = useRef(false);
  const returnFocus = useRef<string | null>(null);
  const copyTimer = useRef<number | undefined>(undefined);

  const ox = useMotionValue(0);
  const oy = useMotionValue(0);
  // The tilt is a physical effect that follows throw speed; it is critically damped so it settles without wobble.
  const tilt = useSpring(0, { stiffness: 340, damping: 37 });

  const personById = useMemo(() => new Map(people.map(person => [person.id, person])), [people]);
  const labelByKey = useMemo(() => { const map = new Map<string, KanbanLabel>(); labelList.forEach(label => { map.set(label.id, label); map.set(label.name.toLowerCase(), label); }); return map; }, [labelList]);
  const labelsOf = useCallback((card: KanbanCard) => card.labels.map(key => labelByKey.get(key) ?? labelByKey.get(key.toLowerCase()) ?? { id: key, name: key, tone: "sky" as const }), [labelByKey]);
  const matchesBase = useCallback((card: KanbanCard) => {
    const query = filters.query.trim().toLowerCase();
    if (query && !card.title.toLowerCase().includes(query) && !card.id.toLowerCase().includes(query)) return false;
    if (filters.priorities.length && !filters.priorities.includes(card.priority ?? "none")) return false;
    if (filters.assignees.length && !filters.assignees.includes(card.assignee)) return false;
    return true;
  }, [filters.query, filters.priorities, filters.assignees]);
  const matches = useCallback((card: KanbanCard) => {
    if (!matchesBase(card)) return false;
    if (filters.statuses.length && !filters.statuses.includes(card.column)) return false;
    return true;
  }, [matchesBase, filters.statuses]);
  const isVisible = useCallback((card: KanbanCard) => matches(card), [matches]);
  const visibleRef = useRef(isVisible);
  useLayoutEffect(() => { visibleRef.current = isVisible; });

  const filtersActive = filters.query.trim() !== "" || filters.statuses.length > 0 || filters.priorities.length > 0 || filters.assignees.length > 0;
  const shownColumns = useMemo(
    () => filters.statuses.length ? columns.filter(column => filters.statuses.includes(column.id)) : columns,
    [columns, filters.statuses],
  );
  const cellOf = useCallback((id: string, list = cardsRef.current) => {
    const card = list.find(item => item.id === id);
    if (!card) return null;
    const key = cellKey(card.column, groupBy === "assignee" ? card.assignee : undefined);
    return { key, index: list.filter(item => inCell(item, key) && visibleRef.current(item)).findIndex(item => item.id === id) };
  }, [groupBy]);

  /* ----------------------------------------------------------------------------------------------------------------
   * Pointer drag
   * -------------------------------------------------------------------------------------------------------------- */

  const locate = useCallback((x: number, y: number) => {
    const region = regionRef.current;
    if (!region) return null;
    const bounds = region.getBoundingClientRect();
    if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return null;
    const cells = Array.from(region.querySelectorAll<HTMLElement>("[data-cell]"));
    let target: HTMLElement | undefined;
    let best = Infinity;
    for (const element of cells) {
      const rect = element.getBoundingClientRect();
      if (y < rect.top - 12 || y > rect.bottom + 12) continue;
      const distance = x < rect.left ? rect.left - x : x > rect.right ? x - rect.right : 0;
      if (distance < best) { best = distance; target = element; }
    }
    if (!target || best > 40) return null;
    const items = Array.from(target.querySelectorAll<HTMLElement>("[data-card-id]"));
    let index = items.length;
    for (let i = 0; i < items.length; i++) {
      const rect = items[i].getBoundingClientRect();
      if (y < rect.top + rect.height / 2) { index = i; break; }
    }
    return { cell: target.dataset.cell!, index };
  }, []);

  const relocate = useCallback(() => {
    const current = dragRef.current;
    if (!current || current.dropping) return;
    const spot = locate(pointer.current.x, pointer.current.y);
    if (spot && (spot.cell !== current.cell || spot.index !== current.index)) setDrag({ ...current, ...spot });
  }, [locate]);

  const placeOverlay = useCallback(() => {
    const region = regionRef.current;
    if (!region) return;
    const rect = region.getBoundingClientRect();
    ox.set(pointer.current.x - rect.left - grab.current.x);
    oy.set(pointer.current.y - rect.top - grab.current.y);
  }, [ox, oy]);

  const begin = useCallback((info: Pending) => {
    const region = regionRef.current;
    const spot = cellOf(info.id);
    if (!region || !spot) return;
    const rect = info.element.getBoundingClientRect();
    const regionRect = region.getBoundingClientRect();
    grab.current = { x: info.x - rect.left, y: info.y - rect.top };
    ox.set(rect.left - regionRect.left);
    oy.set(rect.top - regionRect.top);
    velocity.current = { x: 0, y: 0, t: performance.now(), px: info.x, py: info.y };
    setDrag({ id: info.id, cell: spot.key, index: spot.index, width: rect.width, height: rect.height, origin: { cell: spot.key, index: spot.index }, dropping: false });
    suppressClick.current = true;
    const card = cardsRef.current.find(item => item.id === info.id);
    setAnnouncement(`已拿起${card?.title ?? "任务"}`);
  }, [cellOf, ox, oy]);

  // Auto scroll: the closer the pointer is to an edge, the faster the board (sideways) or the column under it (up and down) scrolls.
  useEffect(() => {
    if (!drag || drag.dropping) return;
    let frame = 0, last = 0;
    const tick = (now: number) => {
      // Speeds are px per 60Hz frame, scaled by the real frame length so a 120Hz screen scrolls at the same pace.
      const rate = last ? Math.min(64, now - last) * 60 / 1000 : 1;
      last = now;
      const { x, y } = pointer.current;
      const speed = (distance: number, edge: number) => distance <= 0 ? 0 : Math.ceil(18 * Math.min(1, distance / edge) ** 2 * rate);
      const scroller = scrollerRef.current;
      let moved = false;
      if (scroller) {
        const rect = scroller.getBoundingClientRect();
        const edge = Math.min(72, rect.width / 5);
        const dx = -speed(rect.left + edge - x, edge) + speed(x - (rect.right - edge), edge);
        const dy = groupBy === "assignee" ? -speed(rect.top + edge - y, edge) + speed(y - (rect.bottom - edge), edge) : 0;
        if (dx || dy) {
          const left = scroller.scrollLeft, top = scroller.scrollTop;
          scroller.scrollLeft += dx;
          scroller.scrollTop += dy;
          moved ||= scroller.scrollLeft !== left || scroller.scrollTop !== top;
        }
        if (groupBy === "status") {
          const cell = Array.from(scroller.querySelectorAll<HTMLElement>("[data-cell]")).find(element => { const r = element.getBoundingClientRect(); return x >= r.left && x <= r.right; });
          if (cell) {
            const r = cell.getBoundingClientRect();
            const edgeY = Math.min(64, r.height / 4);
            const dyCell = -speed(r.top + edgeY - y, edgeY) + speed(y - (r.bottom - edgeY), edgeY);
            if (dyCell) { const top = cell.scrollTop; cell.scrollTop += dyCell; moved ||= cell.scrollTop !== top; }
          }
        }
      }
      if (moved) relocate();
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [drag, relocate, groupBy]);

  const drop = useCallback((cancel = false) => {
    const current = dragRef.current;
    if (!current || current.dropping) return;
    const next = cancel ? { ...current, ...current.origin, dropping: true } : { ...current, dropping: true };
    setDrag(next);
    tilt.set(0);
    const { column: target } = parseCell(next.cell);
    const card = cardsRef.current.find(item => item.id === next.id);
    setAnnouncement(cancel ? "已取消移动" : "已放下" + (card?.title ?? ""));
    const from = parseCell(next.origin.cell).column;
    // 服务端提交发生在放手时，后台标签页暂停动画也不会丢掉这次操作。
    if (!cancel && card && from !== target) onMove(card.id, from, target);
    const finish = () => {
      if (!regionRef.current) return;
      setGeneration(map => ({ ...map, [next.id]: (map[next.id] ?? 0) + 1 }));
      setDrag(null);
    };
    if (reduced) { requestAnimationFrame(finish); return; }
    // The card settles into the slot with a small critically damped spring that chases the slot's live position, so it
    // lands correctly even while neighbours are still gliding. It needs live targets, which a preset transition cannot follow.
    const startedAt = performance.now();
    let vx = velocity.current.x * .4, vy = velocity.current.y * .4, last = startedAt;
    const k = 520, c = 2 * Math.sqrt(k);
    const step = (now: number) => {
      const region = regionRef.current;
      const slot = region?.querySelector<HTMLElement>("[data-placeholder]");
      if (now - startedAt > 600 || !region || !slot) { finish(); return; }
      const dt = Math.min(.032, (now - last) / 1000);
      last = now;
      const regionRect = region.getBoundingClientRect();
      const slotRect = slot.getBoundingClientRect();
      const tx = slotRect.left - regionRect.left, ty = slotRect.top - regionRect.top;
      const x = ox.get(), y = oy.get();
      vx += (k * (tx - x) - c * vx) * dt;
      vy += (k * (ty - y) - c * vy) * dt;
      ox.set(x + vx * dt);
      oy.set(y + vy * dt);
      if (Math.abs(tx - x) < .5 && Math.abs(ty - y) < .5 && Math.abs(vx) < 20 && Math.abs(vy) < 20) { ox.set(tx); oy.set(ty); finish(); return; }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }, [reduced, ox, oy, tilt, onMove]);

  useEffect(() => {
    const onMove = (event: PointerEvent) => {
      const info = pending.current;
      pointer.current = { x: event.clientX, y: event.clientY };
      if (info && event.pointerId === info.pointerId && !dragRef.current) {
        const distance = Math.hypot(event.clientX - info.x, event.clientY - info.y);
        if (info.touch && !info.armed) { if (distance > 8) { window.clearTimeout(info.timer); pending.current = null; } return; }
        if (distance > 5) begin(info);
        else return;
      }
      const current = dragRef.current;
      if (!current || current.dropping || (info && event.pointerId !== info.pointerId)) return;
      const now = performance.now();
      const v = velocity.current;
      const dt = Math.max(1, now - v.t);
      v.x = v.x * .6 + ((event.clientX - v.px) / dt * 1000) * .4;
      v.y = v.y * .6 + ((event.clientY - v.py) / dt * 1000) * .4;
      v.t = now; v.px = event.clientX; v.py = event.clientY;
      if (!reduced) tilt.set(Math.max(-5, Math.min(5, v.x / 200)));
      placeOverlay();
      relocate();
    };
    const onUp = (event: PointerEvent) => {
      const info = pending.current;
      if (info && event.pointerId !== info.pointerId) return;
      if (info) window.clearTimeout(info.timer);
      pending.current = null;
      const current = dragRef.current;
      if (!current || current.dropping) return;
      const spot = event.type === "pointercancel" ? null : locate(event.clientX, event.clientY);
      if (spot) setDrag({ ...current, ...spot });
      drop(!spot);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && dragRef.current) { event.preventDefault(); drop(true); } };
    const onTouchMove = (event: TouchEvent) => { if (dragRef.current || pending.current?.armed) event.preventDefault(); };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("keydown", onKey);
    window.addEventListener("touchmove", onTouchMove, { passive: false });
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("touchmove", onTouchMove);
    };
  }, [begin, drop, locate, placeOverlay, reduced, relocate, tilt]);

  const onCardPointerDown = (event: ReactPointerEvent<HTMLElement>, id: string) => {
    if (groupBy !== "status" || !canMove(id)) return;
    if (event.button !== 0 || dragRef.current) return;
    suppressClick.current = false;
    const touch = event.pointerType !== "mouse";
    const info: Pending = { id, x: event.clientX, y: event.clientY, pointerId: event.pointerId, touch, element: event.currentTarget, armed: !touch };
    pointer.current = { x: event.clientX, y: event.clientY };
    // Touch waits for a short press, so a swipe still scrolls the board.
    if (touch) info.timer = window.setTimeout(() => { if (pending.current === info) { info.armed = true; begin(info); } }, 240);
    pending.current = info;
  };

  /* ----------------------------------------------------------------------------------------------------------------
   * Keyboard: roving focus between cards, Space or Enter opens
   * -------------------------------------------------------------------------------------------------------------- */

  const focusCard = useCallback((id: string) => {
    setFocusId(id);
    requestAnimationFrame(() => {
      const element = regionRef.current?.querySelector<HTMLElement>(`[data-card-id="${CSS.escape(id)}"]`);
      if (!element) return;
      element.focus({ preventScroll: true });
      element.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  }, []);

  const baseCards = cards.filter(matchesBase);
  const visibleCards = filters.statuses.length ? baseCards.filter(card => filters.statuses.includes(card.column)) : baseCards;
  const peopleWithCards = new Set(visibleCards.map(card => card.assignee));
  const lanes: (string | undefined)[] = groupBy === "assignee" ? people.filter(person => peopleWithCards.has(person.id) || (drag && parseCell(drag.cell).lane === person.id)).map(person => person.id) : [undefined];
  const cellCards = (key: string) => visibleCards.filter(card => inCell(card, key));

  const stepFocus = (card: KanbanCard, key: string) => {
    const spot = cellOf(card.id);
    if (!spot) return;
    const { column, lane } = parseCell(spot.key);
    const columnIndex = shownColumns.findIndex(item => item.id === column);
    const laneIndex = lanes.indexOf(lane);
    const list = cellCards(spot.key);
    let target: KanbanCard | undefined;
    if (key === "ArrowUp") target = list[spot.index - 1] ?? (laneIndex > 0 ? cellCards(cellKey(column, lanes[laneIndex - 1])).at(-1) : undefined);
    else if (key === "ArrowDown") target = list[spot.index + 1] ?? (laneIndex >= 0 && laneIndex < lanes.length - 1 ? cellCards(cellKey(column, lanes[laneIndex + 1]))[0] : undefined);
    else {
      const direction = key === "ArrowLeft" ? -1 : 1;
      for (let index = columnIndex + direction; index >= 0 && index < shownColumns.length; index += direction) {
        const next = cellCards(cellKey(shownColumns[index].id, lane));
        if (next.length) { target = next[Math.min(spot.index, next.length - 1)]; break; }
      }
    }
    if (target) focusCard(target.id);
  };

  const openCard = (id: string) => { returnFocus.current = id; setFocusId(id); onSelect(id); };
  const closeCard = () => { onSelect(null); if (returnFocus.current) focusCard(returnFocus.current); };
  const onCardKeyDown = (event: ReactKeyboardEvent<HTMLElement>, card: KanbanCard) => {
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openCard(card.id); }
    else if (event.key.startsWith("Arrow")) { event.preventDefault(); stepFocus(card, event.key); }
  };

  const copyLink = (id?: string) => {
    const url = new URL(id ? `/tasks/${encodeURIComponent(id)}` : "/board", window.location.origin).href;
    window.clearTimeout(copyTimer.current);
    const done = (state: "ok" | "error") => { setCopied(state); setAnnouncement(state === "ok" ? "已复制链接" : "复制链接失败"); copyTimer.current = window.setTimeout(() => setCopied(null), 1600); };
    if (!navigator.clipboard) { done("error"); return; }
    navigator.clipboard.writeText(url).then(() => done("ok"), () => done("error"));
  };
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  // Shortcuts: / filters, c creates, Escape closes the details panel.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const root = rootRef.current;
      if (!root || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      const insideBoardOrFilter = root.contains(target) || Boolean(target?.closest?.("[data-kb-filter]")) || event.target === document.body;
      if (!insideBoardOrFilter) return;
      if (event.key === "Escape" && openId && !dragRef.current && !target?.closest?.("[role=dialog], [role=listbox], [role=menu]")) { closeCard(); return; }
      if (typing(event.target) || target?.closest?.("[role=dialog], [role=menu]")) return;
      if (event.key === "/") { event.preventDefault(); searchRef.current?.focus(); }
      else if (event.key === "c") { event.preventDefault(); onNew(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // Edge fades for the board, the columns, the filter row and the details panel.
  useLayoutEffect(() => { rootRef.current?.querySelectorAll<HTMLElement>("[data-fade]").forEach(updateFade); });
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onScroll = (event: Event) => { const target = event.target as HTMLElement; if (target?.dataset?.fade) updateFade(target); };
    const observer = new ResizeObserver(() => root.querySelectorAll<HTMLElement>("[data-fade]").forEach(updateFade));
    observer.observe(root);
    root.addEventListener("scroll", onScroll, true);
    return () => { observer.disconnect(); root.removeEventListener("scroll", onScroll, true); };
  }, []);

  /* ----------------------------------------------------------------------------------------------------------------
   * Render
   * -------------------------------------------------------------------------------------------------------------- */

  const dragCard = drag ? cards.find(card => card.id === drag.id) : undefined;
  const counts = new Map(columns.map(column => [column.id, visibleCards.filter(card => card.column === column.id).length]));
  if (drag && dragCard) {
    const target = parseCell(drag.cell).column;
    counts.set(dragCard.column, (counts.get(dragCard.column) ?? 1) - 1);
    counts.set(target, (counts.get(target) ?? 0) + 1);
  }
  const over = (column: KanbanColumn) => column.limit !== undefined && (counts.get(column.id) ?? 0) > column.limit;
  const layoutTransition: Transition = reduced || instant ? { duration: 0 } : motionTokens.spring.smooth;
  const openCardData = openId ? cards.find(card => card.id === openId) : undefined;
  const rovingId = focusId && visibleCards.some(card => card.id === focusId) ? focusId : visibleCards[0]?.id;

  const renderCell = (column: KanbanColumn, lane?: string) => {
    const key = cellKey(column.id, lane);
    const list = visibleCards.filter(card => inCell(card, key) && card.id !== drag?.id);
    const slot = drag && drag.cell === key ? drag.index : -1;
    const warn = drag && drag.cell === key && over(column);
    const items: ReactNode[] = list.map(card => {
      const person = personById.get(card.assignee);
      return <motion.div
        key={card.id}
        layoutId={`${uid}-${card.id}-${generation[card.id] ?? 0}`}
        layout="position"
        transition={layoutTransition}
        className={styles.card}
        data-card-id={card.id}
        role="button"
        tabIndex={card.id === rovingId ? 0 : -1}
        aria-label={card.title}
        aria-current={openId === card.id || undefined}
        onFocus={() => { if (focusId !== card.id) setFocusId(card.id); }}
        onPointerDown={event => onCardPointerDown(event, card.id)}
        onClick={() => { if (suppressClick.current) { suppressClick.current = false; return; } openCard(card.id); }}
        onKeyDown={event => onCardKeyDown(event, card)}
      >
        <CardView card={card} person={person} labels={labelsOf(card)} selected={openId === card.id} />
      </motion.div>;
    });
    if (slot >= 0) items.splice(slot, 0, <motion.div key="placeholder" layout="position" transition={layoutTransition} data-placeholder="" className={styles.placeholder} data-warn={warn || undefined} style={{ height: drag!.height }} initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
      {warn ? <span className={styles.placeholderNote}><AlertTriangle size={16} strokeWidth={1.75} aria-hidden="true" /> 超出上限（{column.limit}）</span> : null}
    </motion.div>);
    return <motion.div key={key} layoutScroll={groupBy === "status"} className={styles.cell} data-cell={key} data-fade={groupBy === "status" ? "y" : undefined}
      data-over={over(column) || undefined} data-target={drag && drag.cell === key && !drag.dropping ? "" : undefined}>
      {items}
    </motion.div>;
  };

  // On a phone the bar wraps: search and the grouping switch share the first row, the filters scroll in the second.
  const filterBar = <div className={styles.filterBar} data-kb-filter="">
    <div className={styles.searchWrap} data-filled={filters.query ? "" : undefined}>
      <SearchField ref={searchRef} label="按标题或编号搜索任务" value={filters.query} placeholder="搜索任务" autoComplete="off" spellCheck={false}
        onValueChange={query => { setInstant(true); setFilters(current => ({ ...current, query })); }}
        onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); if (filters.query) setFilters(current => ({ ...current, query: "" })); else event.currentTarget.blur(); } }} />
      <Kbd size="sm" className={styles.searchKey} aria-hidden="true">/</Kbd>
    </div>
    <div className={styles.filterRow} data-fade="x">
      <Picker label="状态" multiple className={styles.filterButton} active={filters.statuses.length > 0}
        options={columns.map((column, index) => ({ id: column.id, label: column.name, icon: <StatusIcon kind={kindOf(column, index, columns.length)} />, hint: String(baseCards.filter(card => card.column === column.id).length) }))}
        value={filters.statuses} onChange={statuses => setFilters(current => ({ ...current, statuses }))}>
        <FilterLead icon={<StatusIcon kind="started" />} count={filters.statuses.length} />状态
      </Picker>
      <Picker label="优先级" multiple className={styles.filterButton} active={filters.priorities.length > 0}
        options={PRIORITIES.map(item => ({ id: item.id, label: item.label, icon: <PriorityIcon value={item.id} />, hint: String(visibleCards.filter(card => (card.priority ?? "none") === item.id).length) }))}
        value={filters.priorities} onChange={priorities => setFilters(current => ({ ...current, priorities }))}>
        <FilterLead icon={<PriorityIcon value="high" />} count={filters.priorities.length} />优先级
      </Picker>
      <Picker label="角色" multiple className={styles.filterButton} active={filters.assignees.length > 0}
        options={people.map(person => ({ id: person.id, label: person.name, icon: <Face person={person} size={20} />, hint: String(visibleCards.filter(card => card.assignee === person.id).length) }))}
        value={filters.assignees} onChange={assignees => setFilters(current => ({ ...current, assignees }))}>
        <FilterLead icon={<CircleUserRound size={16} strokeWidth={1.75} aria-hidden="true" />} count={filters.assignees.length} />角色
      </Picker>
      <AnimatePresence initial={false}>
        {filtersActive && <motion.div key="clear" className={styles.clearSlot}
          initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, transition: { duration: reduced ? 0 : motionTokens.duration.exit } }} transition={{ duration: reduced ? 0 : motionTokens.duration.fast }}>
          <Button variant="ghost" size="sm" className={styles.smallButton} onClick={() => setFilters(() => EMPTY_FILTERS)}>清除</Button>
        </motion.div>}
      </AnimatePresence>
    </div>
    <div className={styles.filterEnd}>
      <SegmentedControl className={styles.groupBy} label="分组" options={GROUPS} value={groupBy} onValueChange={option => { setInstant(false); setGroupBy(option as KanbanGroupBy); }} />
    </div>
  </div>;

  const page = <div ref={regionRef} className={styles.region} data-dragging={drag ? "" : undefined} data-peek-open={openId ? "" : undefined}
        onPointerDownCapture={() => { if (instant) setInstant(false); }}
        onClick={event => { if (openId && !(event.target as HTMLElement).closest("[data-card-id], button, a, input, textarea, form, [data-peek], [data-kb-picker]")) closeCard(); }}>
        <LayoutGroup id={uid}>
          <motion.div ref={scrollerRef} layoutScroll className={styles.scroller} role="region" aria-label="任务状态列" tabIndex={0}
            data-fade={groupBy === "assignee" ? "xy" : "x"} data-mode={groupBy}>
            <div className={styles.board} style={{ ["--cols" as string]: shownColumns.length }} data-mode={groupBy}>
              <div className={styles.headRow}>
                {shownColumns.map((column, index) => {
                  const count = counts.get(column.id) ?? 0;
                  const isOver = over(column);
                  const kind = kindOf(column, index, shownColumns.length);
                  return <div key={column.id} className={styles.columnHead} data-over={isOver || undefined}>
                    <StatusIcon kind={kind} />
                    <span className={styles.columnName}>{column.name}</span>
                    <span className={styles.columnCount} aria-label={column.limit ? `${count} / ${column.limit}` : `${count} 项任务`}><Count value={count} />{column.limit ? <span className={styles.limit}>/{column.limit}</span> : null}</span>
                    <AnimatePresence initial={false}>{isOver ? <motion.span key="over" className={styles.overTag} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: reduced ? 0 : motionTokens.duration.fast }}><Badge size="sm" tone="warning">超出上限</Badge></motion.span> : null}</AnimatePresence>
                  </div>;
                })}
              </div>
              {lanes.map(lane => {
                const person = lane ? personById.get(lane) : undefined;
                return <section key={lane ?? "all"} className={styles.lane} aria-label={person ? `${person.name}` : undefined}>
                  {person ? <div className={styles.laneHead}><Face person={person} size={20} /><span>{person.name}</span><span className={styles.laneCount}><Count value={visibleCards.filter(card => card.assignee === lane && card.id !== drag?.id).length + (drag && parseCell(drag.cell).lane === lane ? 1 : 0)} /></span></div> : null}
                  <div className={styles.row}>{shownColumns.map(column => renderCell(column, lane))}</div>
                </section>;
              })}
            </div>
          </motion.div>
        </LayoutGroup>

        <AnimatePresence>
          {visibleCards.length === 0 && filtersActive && <motion.div key="empty" className={styles.empty} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: reduced ? 0 : motionTokens.duration.fast }}>
            <p>没有符合筛选条件的任务</p>
            <ScreenShellButton variant="secondary" onClick={() => setFilters(() => EMPTY_FILTERS)}>清除筛选</ScreenShellButton>
          </motion.div>}
        </AnimatePresence>

        {drag && dragCard ? <motion.div className={styles.overlay} style={{ x: ox, y: oy, rotate: tilt, width: drag.width }} aria-hidden="true">
          <motion.div className={styles.overlayCard} initial={{ scale: 1 }} animate={{ scale: drag.dropping ? 1 : 1.02 }} transition={reduced ? { duration: 0 } : motionTokens.spring.snappy} data-dropping={drag.dropping || undefined}>
            <CardView card={dragCard} person={personById.get(dragCard.assignee)} labels={labelsOf(dragCard)} />
          </motion.div>
        </motion.div> : null}

        <AnimatePresence>
          {openId ? <Peek key="peek" title={openCardData?.title} id={openId} copied={copied} onClose={closeCard} onCopy={() => copyLink(openId)}>
            {renderDetails(openId)}
          </Peek> : null}
        </AnimatePresence>
      </div>;

  return <MotionConfig reducedMotion="user">
    <div ref={rootRef} className={styles.root}>
      {renderShell({
        title: "任务看板",
        meta: visibleCards.length + " 项",
        actions: <HeaderActions onNew={onNew} />,
        below: filterBar,
      }, page)}
      <p className={styles.srOnly} aria-live="polite">{announcement}</p>
    </div>
  </MotionConfig>;
}

/** The trigger's icon gives way to the number of active choices in the same 18px slot, so the trigger never changes width. */
function FilterLead({ icon, count }: { icon: ReactNode; count: number }) {
  return <span className={styles.lead} data-count={count > 0 || undefined}>
    <span className={styles.leadIcon}>{icon}</span>
    <span className={styles.leadCount} aria-hidden={count === 0 || undefined}>{count > 0 ? <><span className={styles.srOnly}>, </span>{count}<span className={styles.srOnly}> 项已选</span></> : null}</span>
  </span>;
}

/** The copy button's icon follows the result, so success and failure show in place without changing the button's size. */
function CopyGlyph(copied: "ok" | "error" | null) {
  return copied === "ok" ? Check : copied === "error" ? X : Link2;
}

/** Header actions read the shell's size, so the phone layout keeps only icons. */
function HeaderActions({ onNew }: { onNew: () => void }) {
  const phone = useScreenShell().size === "phone";
  return <ScreenShellButton variant="primary" icon={Plus} iconOnly={phone} aria-label="新建任务" aria-keyshortcuts="C" onClick={onNew}>{phone ? null : "新建任务"}</ScreenShellButton>;
}

function Peek({ id, title, copied, onClose, onCopy, children }: {
  id: string;
  title?: string;
  copied: "ok" | "error" | null;
  onClose: () => void;
  onCopy: () => void;
  children: ReactNode;
}) {
  const reduced = useReducedMotion();
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => { panelRef.current?.focus({ preventScroll: true }); }, [id]);
  return <motion.div ref={panelRef} className={styles.peek} data-peek="" role="region" aria-label="任务详情" tabIndex={-1}
    initial={{ opacity: 0, x: 24 }} animate={{ opacity: 1, x: 0, transition: reduced ? { duration: 0 } : motionTokens.spring.smooth }}
    exit={{ opacity: 0, x: 16, transition: { duration: reduced ? 0 : motionTokens.duration.exit, ease: [...motionTokens.ease.standard] } }}>
    <div className={styles.peekBar}>
      <span className={styles.peekTrail}><span className={styles.peekId}>{id}</span></span>
      <Tooltip content={copied === "ok" ? "已复制链接" : copied === "error" ? "复制失败" : "复制任务链接"} side="bottom">
        <ScreenShellButton variant="ghost" iconOnly className={styles.copyButton} data-copied={copied ?? undefined} aria-label="复制任务链接" onClick={onCopy} icon={CopyGlyph(copied)} />
      </Tooltip>
      <Tooltip content="关闭 · Esc" side="bottom"><ScreenShellButton variant="ghost" icon={X} iconOnly aria-label="关闭任务详情" onClick={onClose} /></Tooltip>
    </div>
    <motion.div key={id} className={styles.peekScroll} data-fade="y" initial={{ opacity: 0 }} animate={{ opacity: 1, transition: { duration: reduced ? 0 : motionTokens.duration.fast } }}>
      {title && <h2 className={styles.peekTitle}>{title}</h2>}
      {children}
    </motion.div>
  </motion.div>;
}
