// 轻量可检索 JSON 树（基于 Coss Collapsible + Input，全部走语义 Token）
import { ChevronDown, ChevronRight, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { cn } from "@/lib/utils";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { CopyButton } from "./CopyButton.tsx";

export interface JsonTreeProps {
  data: unknown;
  rootName?: string;
  defaultExpandDepth?: number;
  searchable?: boolean;
  className?: string;
}

function matchesQuery(key: string, value: unknown, q: string): boolean {
  if (!q) return true;
  if (key.toLowerCase().includes(q)) return true;
  if (value === null || value === undefined) return String(value).includes(q);
  if (typeof value !== "object") return String(value).toLowerCase().includes(q);
  if (Array.isArray(value)) {
    return value.some((item, idx) => matchesQuery(String(idx), item, q));
  }
  return Object.entries(value as Record<string, unknown>).some(([k, v]) =>
    matchesQuery(k, v, q),
  );
}

function PrimitiveValue({ value }: { value: unknown }) {
  if (value === null) return <span className="text-muted-foreground">null</span>;
  if (value === undefined) return <span className="text-muted-foreground">undefined</span>;
  if (typeof value === "boolean") {
    return <span className="text-warning-foreground">{String(value)}</span>;
  }
  if (typeof value === "number") {
    return <span className="tabular-nums text-info-foreground">{String(value)}</span>;
  }
  return <span className="break-all text-success-foreground">{JSON.stringify(value)}</span>;
}

function JsonNode({
  name,
  value,
  depth,
  defaultExpandDepth,
  query,
}: {
  name: string;
  value: unknown;
  depth: number;
  defaultExpandDepth: number;
  query: string;
}) {
  const isObject = value !== null && typeof value === "object";
  const entries = useMemo(() => {
    if (!isObject) return [];
    if (Array.isArray(value)) return value.map((v, i) => [String(i), v] as const);
    return Object.entries(value as Record<string, unknown>);
  }, [isObject, value]);

  const [open, setOpen] = useState(depth < defaultExpandDepth);
  const isOpen = query ? true : open;

  if (!matchesQuery(name, value, query)) return null;

  if (!isObject) {
    return (
      <div className="flex items-start gap-1.5 py-0.5 font-mono text-xs leading-5">
        <span className="shrink-0 text-muted-foreground">{name}:</span>
        <PrimitiveValue value={value} />
      </div>
    );
  }

  const isArr = Array.isArray(value);
  const summary = isArr ? `[${entries.length}]` : `{${entries.length}}`;

  return (
    <Collapsible open={isOpen} onOpenChange={setOpen}>
      <CollapsibleTrigger className="flex w-full cursor-pointer items-center gap-1 rounded py-0.5 text-left font-mono text-xs leading-5 hover:bg-accent/60">
        {isOpen ? (
          <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
        )}
        <span className="text-foreground">{name}</span>
        <span className="tabular-nums text-muted-foreground">{summary}</span>
      </CollapsibleTrigger>
      <CollapsiblePanel className="border-l border-border pl-3.5 ms-1.5">
        {entries.map(([k, v]) => (
          <JsonNode
            key={k}
            name={k}
            value={v}
            depth={depth + 1}
            defaultExpandDepth={defaultExpandDepth}
            query={query}
          />
        ))}
      </CollapsiblePanel>
    </Collapsible>
  );
}

export function JsonTree({
  data,
  rootName = "args",
  defaultExpandDepth = 2,
  searchable = true,
  className,
}: JsonTreeProps) {
  const [query, setQuery] = useState("");
  const raw = useMemo(() => {
    try {
      return JSON.stringify(data, null, 2);
    } catch {
      return String(data);
    }
  }, [data]);

  return (
    <div className={cn("overflow-hidden rounded-lg border border-border bg-code", className)}>
      <div className="flex items-center gap-2 border-b border-border bg-muted/40 px-2 py-1.5">
        {searchable ? (
          <InputGroup className="h-6 flex-1">
            <InputGroupAddon align="inline-start">
              <Search className="size-3 text-muted-foreground" />
            </InputGroupAddon>
            <InputGroupInput
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="过滤键或值…"
              aria-label="过滤 JSON"
              className="h-6 text-xs"
            />
          </InputGroup>
        ) : (
          <span className="flex-1 font-mono text-[11px] text-muted-foreground">{rootName}</span>
        )}
        <CopyButton value={raw} label="复制 JSON" />
      </div>
      <div className="pipa-scroll-thin max-h-64 overflow-auto px-2.5 py-2">
        <JsonNode
          name={rootName}
          value={data}
          depth={0}
          defaultExpandDepth={defaultExpandDepth}
          query={query.trim().toLowerCase()}
        />
      </div>
    </div>
  );
}
