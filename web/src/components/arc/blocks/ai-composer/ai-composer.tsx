"use client";

import { useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import * as Menu from "@radix-ui/react-dropdown-menu";
import { motion, useReducedMotion } from "motion/react";
import { Check, ChevronDown, Terminal } from "lucide-react";
import { motionTokens } from "../../lib/motion-tokens";
import { Tooltip } from "../../tooltip/tooltip";
import { SendButton } from "./composer-parts";
import styles from "./ai-composer.module.css";

export interface ComposerCommand {
  name: string;
  description?: string;
  argumentHint?: string;
  source?: string;
}

export interface ComposerModel {
  id: string;
  name: string;
  note?: string;
  mark: ReactNode;
}

export interface ComposerContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

interface AiComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  /** 工作中点发送键会停止当前轮；输入框里按 Enter 仍是发送（插话）。 */
  onStop?: () => void;
  commands: ComposerCommand[];
  models: ComposerModel[];
  model?: ComposerModel;
  onModel: (id: string) => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  disabled?: boolean;
  busy?: boolean;
  placeholder?: string;
  /** 每次新回复递增，用来重置发送键的进度环。 */
  run?: number;
  contextUsage?: ComposerContextUsage;
}

const MIN_FIELD = 40;
const MAX_FIELD = 208;
const RING = 2 * Math.PI * 6;

function formatCompact(value: number) {
  if (value >= 1_000_000) return `${+(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${+(value / 1_000).toFixed(1)}K`;
  return `${Math.round(value)}`;
}

function ContextRing({ usage }: { usage?: ComposerContextUsage }) {
  if (!usage || usage.percent === null || usage.tokens === null || usage.tokens <= 0) return null;
  const percent = Math.max(0, Math.min(100, usage.percent));
  const label = `上下文 ${formatCompact(usage.tokens)} / ${formatCompact(usage.contextWindow)} · ${Math.round(percent)}%`;
  return <Tooltip content={label}>
    <span className={styles.contextChip} aria-label={label}>
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="6" className={styles.contextTrack} />
        <circle cx="8" cy="8" r="6" className={styles.contextFill} strokeDasharray={`${(percent / 100) * RING} ${RING}`} transform="rotate(-90 8 8)" />
      </svg>
      <span>{Math.round(percent)}%</span>
    </span>
  </Tooltip>;
}

function ModelName({ name }: { name: string }) {
  const inner = useRef<HTMLSpanElement>(null);
  const measured = useRef(false);
  const [size, setSize] = useState<{ width: number | "auto"; animate: boolean }>({ width: "auto", animate: false });
  const reduced = useReducedMotion();
  useLayoutEffect(() => {
    const node = inner.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const animate = measured.current;
      measured.current = true;
      setSize({ width: Math.ceil(entry.borderBoxSize?.[0]?.inlineSize ?? node.offsetWidth), animate });
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return <motion.span className={`${styles.morph} ${styles.modelText}`} initial={false} animate={{ width: size.width }}
    transition={size.animate && !reduced ? motionTokens.spring.smooth : { duration: 0 }}>
    <span ref={inner} className={styles.morphInner}><span className={styles.modelName}>{name}</span></span>
  </motion.span>;
}

function ModelMenu({ models, model, disabled, onModel }: Pick<AiComposerProps, "models" | "model" | "onModel"> & { disabled?: boolean }) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const viaPointer = useRef(false);
  const label = model?.name ?? "选择模型";
  return <Menu.Root modal={false}>
    <Menu.Trigger asChild disabled={disabled || !models.length}>
      <button ref={triggerRef} type="button" className={styles.modelChip} aria-label={model ? `模型：${label}` : label}
        onPointerDown={() => { viaPointer.current = true; }} onKeyDown={() => { viaPointer.current = false; }}>
        {model && <span className={styles.modelMark}>{model.mark}</span>}
        <ModelName name={label} />
        <ChevronDown className={styles.chevron} aria-hidden="true" />
      </button>
    </Menu.Trigger>
    <Menu.Portal>
      <Menu.Content className={`${styles.menu} ${styles.modelMenu}`} side="top" align="end" sideOffset={8} collisionPadding={12} loop
        onCloseAutoFocus={(event) => {
          if (!viaPointer.current) return;
          event.preventDefault();
          triggerRef.current?.focus({ preventScroll: true, focusVisible: false } as FocusOptions);
        }} onPointerDownCapture={() => { viaPointer.current = true; }} onKeyDownCapture={() => { viaPointer.current = false; }}>
        <Menu.RadioGroup aria-label="模型" value={model?.id ?? ""} onValueChange={onModel}>
          {models.map((item) => <Menu.RadioItem key={item.id} value={item.id} className={`${styles.menuItem} ${styles.modelItem}`}>
            <span className={styles.modelMark}>{item.mark}</span>
            <span className={styles.modelItemText}>
              <span className={styles.modelItemName}>{item.name}</span>
              {item.note && <span className={styles.modelItemNote}>{item.note}</span>}
            </span>
            <Menu.ItemIndicator className={styles.modelCheck}><Check aria-hidden="true" /></Menu.ItemIndicator>
          </Menu.RadioItem>)}
        </Menu.RadioGroup>
      </Menu.Content>
    </Menu.Portal>
  </Menu.Root>;
}

/** UIArc Pro AI Composer 的输入区：只有真实能力——`/` 命令、模型切换、上下文占用、发送/停止。 */
export function AiComposer({
  value, onChange, onSend, onStop, commands, models, model, onModel, inputRef,
  disabled, busy, placeholder = "给 Router 发消息，/ 调用命令", run = 0, contextUsage,
}: AiComposerProps) {
  const reduced = useReducedMotion() ?? false;
  const hintId = useId();
  const listId = useId();
  const mirrorRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(MIN_FIELD);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState(false);

  const slashMatch = /(?:^|\n)\/(\S*)$/.exec(value);
  const slashWord = slashMatch?.[1];
  const slashStart = slashMatch ? slashMatch.index + slashMatch[0].lastIndexOf("/") : -1;
  const query = slashWord?.toLowerCase() ?? "";
  const matches = slashWord === undefined || commands.length === 0
    ? []
    : commands.filter((command) => command.name.toLowerCase().includes(query) || (command.description ?? "").toLowerCase().includes(query));
  const popOpen = slashWord !== undefined && !dismissed && commands.length > 0;
  const activeIndex = matches.length ? Math.min(active, matches.length - 1) : 0;
  const ready = Boolean(value.trim()) && !disabled;
  const canSend = ready;

  useLayoutEffect(() => {
    const node = mirrorRef.current;
    if (!node) return;
    const observer = new ResizeObserver(() => setHeight(Math.min(MAX_FIELD, Math.max(MIN_FIELD, Math.ceil(node.offsetHeight)))));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  function pick(index: number) {
    const command = matches[index];
    if (!command) return;
    const prefix = slashStart >= 0 ? value.slice(0, slashStart) : "";
    onChange(`${prefix}/${command.name}${command.argumentHint ? " " : ""}`);
    setDismissed(true);
    inputRef.current?.focus();
  }

  function send() {
    if (canSend) onSend();
  }

  return <div className={styles.composer}>
    <form className={styles.surface} onSubmit={(event) => { event.preventDefault(); send(); }}>
      <div className={styles.field} data-busy={busy || undefined}>
        <div className={styles.backdrop} aria-hidden="true"><div className={styles.mirror} ref={mirrorRef}>{value}{"\u200b"}</div></div>
        <textarea className={styles.input} ref={inputRef} value={value} rows={1} spellCheck disabled={disabled} placeholder={placeholder}
          aria-label="消息" aria-describedby={hintId} aria-controls={popOpen ? listId : undefined} aria-activedescendant={popOpen && matches[activeIndex] ? `${listId}-${activeIndex}` : undefined}
          style={{ height, overflowY: height >= MAX_FIELD ? "auto" : "hidden" }}
          onChange={(event) => { setDismissed(false); setActive(0); onChange(event.target.value); }}
          onKeyDown={(event) => {
            if (popOpen && matches.length) {
              if (event.key === "ArrowDown") { event.preventDefault(); setActive((index) => (index + 1) % matches.length); return; }
              if (event.key === "ArrowUp") { event.preventDefault(); setActive((index) => (index - 1 + matches.length) % matches.length); return; }
              if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) { event.preventDefault(); pick(activeIndex); return; }
              if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setDismissed(true); return; }
            }
            if (event.key === "Escape") {
              if (busy && onStop) { event.preventDefault(); onStop(); }
              return;
            }
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            send();
          }} />
        <span id={hintId} className={styles.srOnly}>Enter 发送，Shift + Enter 换行；工作中 Enter 发送即插话，Esc 停止。</span>
      </div>

      {popOpen && <div className={`${styles.pop} ${styles.composerPop}`} id={listId} role="listbox" aria-label="可用命令">
        <div className={styles.popGroup}>命令 · {matches.length ? `${matches.length} 项` : "没有匹配"}</div>
        {matches.length === 0 && <p className={styles.popEmpty}>没有匹配的命令。</p>}
        {matches.map((command, index) => <div key={`${command.source ?? "prompt"}-${command.name}`} id={`${listId}-${index}`} role="option" aria-selected={index === activeIndex}
          className={styles.option} data-active={index === activeIndex || undefined} onPointerEnter={() => setActive(index)} onPointerDown={(event) => { event.preventDefault(); pick(index); }}>
          <Terminal className={styles.optionGlyph} aria-hidden="true" />
          <span className={styles.optionText}>
            <span className={styles.optionLabel}>/{command.name}{command.argumentHint ? ` ${command.argumentHint}` : ""}</span>
            {command.description && <span className={styles.optionHint}>{command.description}</span>}
          </span>
          {command.source && <span className={styles.optionSource}>{command.source}</span>}
        </div>)}
        <div className={styles.popFooter}><span>↑↓ 选择</span><span>Enter 填入</span><span>Esc 关闭</span></div>
      </div>}

      <div className={styles.toolbar}>
        <div className={styles.toolGroup}>
          {commands.length > 0 && <Tooltip content="命令">
            <button type="button" className={styles.iconButton} aria-label="打开命令" aria-expanded={popOpen}
              onClick={() => { setDismissed(false); setActive(0); onChange(value ? `${value}${value.endsWith("\n") ? "" : "\n"}/` : "/"); inputRef.current?.focus(); }}>
              <Terminal aria-hidden="true" />
            </button>
          </Tooltip>}
          <ContextRing usage={contextUsage} />
        </div>
        <div className={styles.toolGroup}>
          {models.length > 0 && <ModelMenu models={models} model={model} disabled={disabled} onModel={onModel} />}
          <SendButton
            state={busy ? "generating" : ready ? "ready" : "empty"}
            progress={null}
            progressSeconds={0.12}
            run={run}
            label={busy ? "停止生成" : disabled ? "连接断开" : ready ? "发送消息" : "输入内容后发送"}
            reduced={reduced}
            onSend={send}
            onStop={() => onStop?.()}
          />
        </div>
      </div>
    </form>
    <div className={styles.composerHint}>
      <span>Enter 发送 · Shift+Enter 换行</span>
      <span>{busy ? "工作中发送 = 插话 · Esc 停止" : "Router 空闲"}</span>
    </div>
  </div>;
}

export default AiComposer;