import type { ComponentType, CSSProperties } from "react";

/** Any lucide icon, or your own component that takes the same size and stroke props. */
export type KanbanIcon = ComponentType<{ size?: number | string; strokeWidth?: number | string; className?: string; style?: CSSProperties }>;

export type KanbanTone = "teal" | "sky" | "orchid" | "violet" | "rose" | "amber" | "green";
/** Drives the column's status mark. Leave it out and the board infers it from the column order. */
export type KanbanStatusKind = "backlog" | "unstarted" | "started" | "review" | "done" | "blocked" | "failed";
export type KanbanPriority = "urgent" | "high" | "medium" | "low" | "none";

export interface KanbanColumn {
  id: string;
  name: string;
  /** Work in progress limit. The column warns once it holds more cards. */
  limit?: number;
  kind?: KanbanStatusKind;
}
export interface KanbanPerson { id: string; name: string; avatar?: string }
export interface KanbanLabel {
  id: string;
  name: string;
  tone: KanbanTone;
  /** Drawn in the tone beside the label name. Without one a tag glyph is used. */
  icon?: KanbanIcon;
}
export interface KanbanCard {
  id: string;
  title: string;
  column: string;
  assignee: string;
  labels: string[];
  priority?: KanbanPriority;
  running?: boolean;
  blockedCount?: number;
  planned?: string;
}
