// YAML Front Matter 紧凑可折叠属性条（Coss UI 原语 + 无损往返）
import { AlertTriangle, ChevronDown, ChevronRight, Plus, Trash2, X } from "lucide-react";
import { useMemo, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control.tsx";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import {
  type FrontMatterEntry,
  parseYamlSafe,
  updateYamlEntries,
} from "../lib/markdown-doc.ts";

interface FrontMatterCardProps {
  hasFrontMatter: boolean;
  rawYaml: string;
  onChange: (next: { hasFrontMatter: boolean; rawYaml: string }) => void;
}

type FieldKind = "string" | "array" | "boolean" | "number";

const FIELD_KIND_ITEMS: Array<{ value: FieldKind; label: string }> = [
  { value: "string", label: "文本" },
  { value: "array", label: "标签数组" },
  { value: "boolean", label: "开关" },
  { value: "number", label: "数字" },
];

function toEditableValue(value: unknown, kind: FieldKind): unknown {
  if (kind === "boolean") return Boolean(value);
  if (kind === "number") {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }
  if (kind === "array") {
    if (Array.isArray(value)) return value.map((v) => String(v));
    return value ? [String(value)] : [];
  }
  if (value === null || value === undefined) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function summarizeChip(entry: FrontMatterEntry): string {
  if (entry.kind === "array" && Array.isArray(entry.value)) {
    return `${entry.key}: ${entry.value.length}项`;
  }
  if (entry.kind === "boolean") {
    return `${entry.key}: ${entry.value ? "是" : "否"}`;
  }
  const s = entry.value === null || entry.value === undefined ? "" : String(entry.value);
  return `${entry.key}: ${s.length > 20 ? `${s.slice(0, 20)}…` : s}`;
}

function TagChipsEditor({
  value,
  onChange,
  ariaLabel,
}: {
  value: string[];
  onChange: (next: string[]) => void;
  ariaLabel: string;
}) {
  const [draft, setDraft] = useState("");

  const add = () => {
    const tag = draft.trim();
    if (!tag) return;
    if (!value.includes(tag)) {
      onChange([...value, tag]);
    }
    setDraft("");
  };

  return (
    <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-input bg-background px-2 py-1">
      {value.map((tag) => (
        <Badge key={tag} variant="secondary" size="sm" className="gap-1">
          <span>{tag}</span>
          <button
            type="button"
            aria-label={`移除 ${tag}`}
            onClick={() => onChange(value.filter((t) => t !== tag))}
            className="cursor-pointer opacity-70 hover:opacity-100"
          >
            <X className="size-2.5" />
          </button>
        </Badge>
      ))}
      <input
        type="text"
        value={draft}
        aria-label={ariaLabel}
        placeholder="输入后回车添加"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === ",") {
            e.preventDefault();
            add();
          } else if (e.key === "Backspace" && !draft && value.length > 0) {
            onChange(value.slice(0, -1));
          }
        }}
        onBlur={add}
        className="min-w-[100px] flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
      />
    </div>
  );
}

export function FrontMatterCard({ hasFrontMatter, rawYaml, onChange }: FrontMatterCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [mode, setMode] = useState<"fields" | "yaml">("fields");
  const [newKey, setNewKey] = useState("");
  const [newKind, setNewKind] = useState<FieldKind>("string");

  const parsed = useMemo(() => parseYamlSafe(rawYaml), [rawYaml]);

  const commitEntries = (entries: Array<{ key: string; value: unknown }>) => {
    const nextYaml = updateYamlEntries(rawYaml, entries);
    onChange({
      hasFrontMatter: nextYaml.trim().length > 0,
      rawYaml: nextYaml,
    });
  };

  const handleUpdateValue = (key: string, value: unknown) => {
    const next = parsed.entries.map((e) =>
      e.key === key ? { key: e.key, value } : { key: e.key, value: e.value },
    );
    commitEntries(next);
  };

  const handleRemoveKey = (key: string) => {
    const next = parsed.entries
      .filter((e) => e.key !== key)
      .map((e) => ({ key: e.key, value: e.value }));
    commitEntries(next);
  };

  const handleAddKey = () => {
    const k = newKey.trim();
    if (!k) return;
    if (parsed.entries.some((e) => e.key === k)) {
      setNewKey("");
      return;
    }
    const defaultVal =
      newKind === "array" ? [] : newKind === "boolean" ? false : newKind === "number" ? 0 : "";
    commitEntries([
      ...parsed.entries.map((e) => ({ key: e.key, value: e.value })),
      { key: k, value: defaultVal },
    ]);
    setNewKey("");
  };

  if (!hasFrontMatter) {
    return (
      <div className="mb-3">
        <Button
          variant="ghost"
          size="xs"
          onClick={() => {
            onChange({ hasFrontMatter: true, rawYaml: "title: \ntags: []" });
            setExpanded(true);
          }}
        >
          <Plus />
          <span>添加文档属性（YAML Front Matter）</span>
        </Button>
      </div>
    );
  }

  return (
    <div className="mb-4 rounded-lg border border-border bg-muted/40">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left text-xs font-medium text-muted-foreground hover:text-foreground"
        >
          {expanded ? (
            <ChevronDown className="size-3.5 shrink-0" />
          ) : (
            <ChevronRight className="size-3.5 shrink-0" />
          )}
          <span className="shrink-0">文档属性</span>
          {!expanded && parsed.entries.length > 0 ? (
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {parsed.entries.slice(0, 4).map((e) => (
                <Badge key={e.key} size="sm" variant="outline" className="font-mono">
                  {summarizeChip(e)}
                </Badge>
              ))}
              {parsed.entries.length > 4 ? (
                <span className="font-mono text-xs tabular-nums text-muted-foreground">
                  +{parsed.entries.length - 4}
                </span>
              ) : null}
            </div>
          ) : null}
          {parsed.error ? (
            <Badge size="sm" variant="warning">
              YAML 语法待修复
            </Badge>
          ) : null}
        </button>

        {expanded ? (
          <SegmentedControl size="sm">
            <SegmentedControlItem
              aria-pressed={mode === "fields"}
              data-pressed={mode === "fields" ? "" : undefined}
              onClick={() => setMode("fields")}
            >
              属性表
            </SegmentedControlItem>
            <SegmentedControlItem
              aria-pressed={mode === "yaml"}
              data-pressed={mode === "yaml" ? "" : undefined}
              onClick={() => setMode("yaml")}
            >
              YAML 源码
            </SegmentedControlItem>
          </SegmentedControl>
        ) : null}
      </div>

      {expanded ? (
        <div className="flex flex-col gap-3 border-t border-border bg-card px-3 py-3 rounded-b-lg">
          {parsed.error ? (
            <Alert variant="warning">
              <AlertTriangle />
              <AlertTitle>Front Matter 解析提示</AlertTitle>
              <AlertDescription>{parsed.error}（切换至源码编辑可无损修复）</AlertDescription>
            </Alert>
          ) : null}

          {mode === "yaml" || parsed.error ? (
            <Textarea
              aria-label="YAML Front Matter 源码"
              value={rawYaml}
              onChange={(e) =>
                onChange({
                  hasFrontMatter: e.target.value.trim().length > 0,
                  rawYaml: e.target.value,
                })
              }
              rows={Math.max(4, Math.min(14, rawYaml.split("\n").length + 1))}
              className="font-mono text-xs"
            />
          ) : (
            <>
              <div className="divide-y divide-border">
                {parsed.entries.map((entry) => (
                  <div
                    key={entry.key}
                    className="grid grid-cols-1 gap-2 py-2 sm:grid-cols-[140px_minmax(0,1fr)_auto] sm:items-center"
                  >
                    <span className="truncate font-mono text-xs font-medium text-muted-foreground">
                      {entry.key}
                    </span>

                    <div className="min-w-0">
                      {entry.kind === "boolean" ? (
                        <Switch
                          checked={Boolean(entry.value)}
                          onCheckedChange={(checked) => handleUpdateValue(entry.key, checked)}
                          aria-label={entry.key}
                        />
                      ) : entry.kind === "array" ? (
                        <TagChipsEditor
                          value={toEditableValue(entry.value, "array") as string[]}
                          onChange={(tags) => handleUpdateValue(entry.key, tags)}
                          ariaLabel={entry.key}
                        />
                      ) : entry.kind === "object" ? (
                        <div className="truncate rounded-md border border-border bg-muted px-2.5 py-1.5 font-mono text-xs text-muted-foreground">
                          {JSON.stringify(entry.value)}（请切到 YAML 源码编辑）
                        </div>
                      ) : (
                        <Input
                          size="sm"
                          type={entry.kind === "number" ? "number" : "text"}
                          value={String(
                            toEditableValue(
                              entry.value,
                              entry.kind === "number" ? "number" : "string",
                            ),
                          )}
                          onChange={(e) =>
                            handleUpdateValue(
                              entry.key,
                              entry.kind === "number" ? Number(e.target.value) : e.target.value,
                            )
                          }
                          aria-label={entry.key}
                        />
                      )}
                    </div>

                    <Button
                      variant="ghost"
                      size="icon-xs"
                      onClick={() => handleRemoveKey(entry.key)}
                      aria-label={`删除属性 ${entry.key}`}
                    >
                      <Trash2 />
                    </Button>
                  </div>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-2 border-t border-border pt-2.5">
                <div className="min-w-[140px] flex-1">
                  <Input
                    size="sm"
                    value={newKey}
                    onChange={(e) => setNewKey(e.target.value)}
                    placeholder="新属性名（如 tags、status）"
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleAddKey();
                      }
                    }}
                  />
                </div>
                <div className="w-[116px] shrink-0">
                  <Select
                    items={FIELD_KIND_ITEMS}
                    value={newKind}
                    onValueChange={(v) => {
                      if (v) setNewKind(v as FieldKind);
                    }}
                  >
                    <SelectTrigger size="sm" aria-label="属性类型" className="min-w-0">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {FIELD_KIND_ITEMS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleAddKey}
                  disabled={!newKey.trim()}
                >
                  <Plus />
                  <span>添加属性</span>
                </Button>
              </div>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
