"use client";

import { useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import * as Menu from "@radix-ui/react-dropdown-menu";
import { motion, useReducedMotion } from "motion/react";
import { ArrowUp, Check, ChevronDown } from "lucide-react";
import { motionTokens } from "../../lib/motion-tokens";
import { Tooltip } from "../../tooltip/tooltip";
import styles from "./ai-composer.module.css";

export interface ComposerModel {
  id: string;
  name: string;
  note?: string;
  mark: ReactNode;
}

interface AiComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  models: ComposerModel[];
  model?: ComposerModel;
  onModel: (id: string) => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  disabled?: boolean;
  busy?: boolean;
  placeholder?: string;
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

function ModelMenu({ models, model, disabled, onModel }: Pick<AiComposerProps, "models" | "model" | "disabled" | "onModel">) {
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
        onCloseAutoFocus={event => {
          if (!viaPointer.current) return;
          event.preventDefault();
          triggerRef.current?.focus({ preventScroll: true, focusVisible: false } as FocusOptions);
        }} onPointerDownCapture={() => { viaPointer.current = true; }} onKeyDownCapture={() => { viaPointer.current = false; }}>
        <Menu.RadioGroup aria-label="模型" value={model?.id ?? ""} onValueChange={onModel}>
          {models.map(item => <Menu.RadioItem key={item.id} value={item.id} className={`${styles.menuItem} ${styles.modelItem}`}>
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

const MIN_FIELD = 40;
const MAX_FIELD = 208;

/** UIArc Pro AI Composer 的输入区。消息、模型与会话由宿主管理。 */
export function AiComposer({ value, onChange, onSend, models, model, onModel, inputRef, disabled, busy, placeholder }: AiComposerProps) {
  const reduced = useReducedMotion();
  const hintId = useId();
  const mirrorRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(MIN_FIELD);
  const ready = !!value.trim() && !disabled;
  const sendLabel = busy ? "发送补充" : "发送消息";
  function send() {
    if (ready) onSend();
  }
  useLayoutEffect(() => {
    const node = mirrorRef.current;
    if (!node) return;
    const observer = new ResizeObserver(() => setHeight(Math.min(MAX_FIELD, Math.max(MIN_FIELD, node.offsetHeight))));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return <div className={styles.composer}>
    <form className={styles.surface} onSubmit={event => { event.preventDefault(); send(); }}>
      <div className={styles.field}>
        <div className={styles.backdrop} aria-hidden="true"><div className={styles.mirror} ref={mirrorRef}>{value}{"\u200b"}</div></div>
        <textarea className={styles.input} ref={inputRef} value={value} rows={1} spellCheck placeholder={placeholder}
          aria-label="消息" aria-describedby={hintId} style={{ height, overflowY: height >= MAX_FIELD ? "auto" : "hidden" }}
          onChange={event => onChange(event.target.value)} onKeyDown={event => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            send();
          }} />
        <span id={hintId} className={styles.srOnly}>Enter 发送，Shift + Enter 换行。</span>
      </div>
      <div className={styles.toolbar}>
        <ModelMenu models={models} model={model} disabled={disabled} onModel={onModel} />
        <Tooltip content={sendLabel}>
          <motion.button type="submit" className={styles.send} data-state={ready ? "ready" : "empty"}
            aria-label={sendLabel} aria-disabled={!ready || undefined}
            whileTap={ready && !reduced ? { scale: .92 } : undefined} transition={motionTokens.spring.snappy}>
            <span className={styles.sendGlyph}><ArrowUp aria-hidden="true" /></span>
          </motion.button>
        </Tooltip>
      </div>
    </form>
  </div>;
}
