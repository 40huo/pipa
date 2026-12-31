// 行内可编辑标题（点击编辑，Enter 保存 / Esc 取消）
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";

export interface InlineTitleEditProps {
  value: string;
  onSave: (next: string) => void;
  ariaLabel?: string;
  placeholder?: string;
  className?: string;
}

export function InlineTitleEdit({
  value,
  onSave,
  ariaLabel = "编辑标题",
  placeholder = "输入标题",
  className,
}: InlineTitleEditProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  const commit = () => {
    const trimmed = draft.trim();
    setEditing(false);
    if (!trimmed) {
      setDraft(value);
      return;
    }
    if (trimmed !== value) {
      onSave(trimmed);
    }
  };

  if (editing) {
    return (
      <Input
        ref={inputRef}
        size="sm"
        value={draft}
        aria-label={ariaLabel}
        placeholder={placeholder}
        className={cn("max-w-sm font-semibold", className)}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            setDraft(value);
            setEditing(false);
          }
        }}
      />
    );
  }

  return (
    <button
      type="button"
      onClick={() => setEditing(true)}
      title="点击编辑标题"
      className={cn(
        "cursor-text truncate rounded-md px-1.5 py-0.5 text-left font-semibold tracking-tight text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
    >
      {value || placeholder}
    </button>
  );
}
