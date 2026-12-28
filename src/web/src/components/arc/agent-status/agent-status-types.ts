import type { ComponentType, ReactNode, SVGProps } from "react";

export type AgentRunStatus = "idle" | "working" | "needs-input" | "paused" | "done" | "failed" | "stopped";
export type AgentStepStatus = "pending" | "active" | "waiting" | "done" | "failed" | "skipped";
export type AgentIcon = ComponentType<SVGProps<SVGSVGElement> & { size?: number | string; strokeWidth?: number | string }>;

export interface AgentActivity {
  label: string;
  icon?: AgentIcon;
  progress?: { value: number; total: number };
}

export interface AgentStep {
  id: string;
  label: string;
  icon?: AgentIcon;
  status: AgentStepStatus;
  startedAt?: number;
  durationMs?: number;
  onSelect?: () => void;
}

export interface AgentInfo {
  name: string;
  mark?: ReactNode;
}
