import type { ReactNode } from "react";

export type AiCommandMode = "search" | "ask";

export interface AiCommandItem {
  id: string;
  label: string;
  group?: string;
  icon?: ReactNode;
  meta?: string;
  shortcut?: string | readonly string[];
  keywords?: readonly string[];
  suggested?: boolean;
  onSelect?: () => void;
}

export interface AiCommandSource {
  id: string;
  title: string;
  description?: string;
  mark?: ReactNode;
  href?: string;
}

export interface AiCommandAction {
  id: string;
  label: string;
  meta?: string;
  mark?: ReactNode;
  runningLabel?: string;
  doneLabel?: string;
  doneMeta?: string;
  errorLabel?: string;
  run?: (signal: AbortSignal) => Promise<string | void> | string | void;
}

export interface AiCommandAnswer {
  text?: string;
  sources?: readonly AiCommandSource[];
  actions?: readonly AiCommandAction[];
}

export interface AiCommandAskHelpers {
  signal: AbortSignal;
  append: (delta: string) => void;
  setSources: (sources: readonly AiCommandSource[]) => void;
}

export type AiCommandAsk = (question: string, helpers: AiCommandAskHelpers) => Promise<AiCommandAnswer | void>;
