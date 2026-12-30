// YAML Front Matter 可折叠结构化属性卡片（支持可视化编辑 + YAML 源码切换 + 无损往返）
import { ChevronDown, ChevronRight, Plus, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import {
  type FrontMatterEntry,
  parseYamlSafe,
  updateYamlEntries,
} from "../lib/markdown-doc.ts";
import { Alert } from "./arc/alert/alert.tsx";
import { Badge } from "./arc/badge/badge.tsx";
import { Button } from "./arc/button/button.tsx";
import { Input } from "./arc/input/input.tsx";
import SegmentedControl from "./arc/segmented-control/segmented-control.tsx";
import { Select } from "./arc/select/select.tsx";
import { Switch } from "./arc/switch/switch.tsx";
import { TagInput } from "./arc/tag-input/tag-input.tsx";
import { Textarea } from "./arc/textarea/textarea.tsx";

export interface FrontMatterCardProps {
  hasFrontMatter: boolean;
  rawYaml: string;
  onChange: (next: { hasFrontMatter: boolean; rawYaml: string }) => void;
}

type FieldKind = "string" | "array" | "boolean" | "number";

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
    commitEntries([...parsed.entries.map((e) => ({ key: e.key, value: e.value })), { key: k, value: defaultVal }]);
    setNewKey("");
  };

  if (!hasFrontMatter) {
    return (
      <div className="mb-3">
        <button
          type="button"
          onClick={() => {
            onChange({ hasFrontMatter: true, rawYaml: "title: \ntags: []" });
            setExpanded(true);
          }}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-muted)] hover:text-[var(--foreground)]"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>添加文档属性（YAML Front Matter）</span>
        </button>
      </div>
    );
  }

  return (
    <div className="mb-4 rounded-xl border border-[var(--border)] bg-[var(--surface)]">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--foreground)]"
        >
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0" />
          )}
          <span className="shrink-0">文档属性</span>
          {!expanded && parsed.entries.length > 0 ? (
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {parsed.entries.slice(0, 4).map((e) => (
                <Badge key={e.key} size="sm" tone="neutral">
                  {summarizeChip(e)}
                </Badge>
              ))}
              {parsed.entries.length > 4 ? (
                <span className="pipa-num text-xs text-[var(--text-muted)]">
                  +{parsed.entries.length - 4}
                </span>
              ) : null}
            </div>
          ) : null}
          {parsed.error ? (
            <Badge size="sm" tone="warning">
              YAML 语法待修复
            </Badge>
          ) : null}
        </button>

        {expanded ? (
          <SegmentedControl
            label="属性编辑模式"
            options={[
              { value: "fields", label: "属性表" },
              { value: "yaml", label: "YAML 源码" },
            ]}
            value={mode}
            onValueChange={(v) => setMode(v as "fields" | "yaml")}
          />
        ) : null}
      </div>

      {expanded ? (
        <div className="border-t border-[var(--border-subtle)] px-3 py-3 space-y-3">
          {parsed.error ? (
            <Alert tone="warning" title="Front Matter 解析提示">
              {parsed.error}（已切换至源码编辑可无损修复）
            </Alert>
          ) : null}

          {mode === "yaml" || parsed.error ? (
            <Textarea
              label="YAML Front Matter 源码"
              value={rawYaml}
              onChange={(e) =>
                onChange({
                  hasFrontMatter: e.target.value.trim().length > 0,
                  rawYaml: e.target.value,
                })
              }
              rows={Math.max(4, Math.min(14, rawYaml.split("\n").length + 1))}
              className="pipa-mono text-xs"
            />
          ) : (
            <>
              <div className="divide-y divide-[var(--border-subtle)]">
                {parsed.entries.map((entry) => (
                  <div
                    key={entry.key}
                    className="grid grid-cols-1 gap-2 py-2.5 sm:grid-cols-[140px_minmax(0,1fr)_auto] sm:items-center"
                  >
                    <span className="pipa-mono truncate text-xs font-medium text-[var(--text-secondary)]">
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
                        <TagInput
                          label=""
                          value={toEditableValue(entry.value, "array") as string[]}
                          onValueChange={(tags) => handleUpdateValue(entry.key, tags)}
                          placeholder="输入后回车添加"
                        />
                      ) : entry.kind === "object" ? (
                        <div className="pipa-mono truncate rounded-md border border-[var(--border-subtle)] bg-[var(--surface-muted)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)]">
                          {JSON.stringify(entry.value)}（请切到 YAML 源码编辑）
                        </div>
                      ) : (
                        <Input
                          label=""
                          type={entry.kind === "number" ? "number" : "text"}
                          value={String(toEditableValue(entry.value, entry.kind === "number" ? "number" : "string"))}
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
                      size="sm"
                      iconOnly
                      onClick={() => handleRemoveKey(entry.key)}
                      aria-label={`删除属性 ${entry.key}`}
                    >
                      <Trash2 className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    </Button>
                  </div>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border-subtle)] pt-2.5">
                <div className="min-w-[140px] flex-1">
                  <Input
                    label=""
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
                <div className="w-[120px] shrink-0">
                  <Select
                    label=""
                    aria-label="属性类型"
                    value={newKind}
                    onValueChange={(v) => setNewKind(v as FieldKind)}
                    options={[
                      { value: "string", label: "文本" },
                      { value: "array", label: "标签数组" },
                      { value: "boolean", label: "开关" },
                      { value: "number", label: "数字" },
                    ]}
                  />
                </div>
                <Button variant="secondary" size="sm" onClick={handleAddKey} disabled={!newKey.trim()}>
                  <Plus className="h-3.5 w-3.5" />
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
