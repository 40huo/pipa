/** AI Composer 的共享类型与 effort 标签。模型清单与命令由宿主注入，组件不内置。 */

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export const efforts: Effort[] = ["low", "medium", "high", "xhigh", "max"];
export const effortLabel: Record<Effort, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Xhigh", max: "Max" };

export type ModelMarkId = "claude" | "openai" | "gemini";

export interface ComposerModel {
  id: string;
  /** Full name in the menu, for example "Claude Opus 5.5". */
  name: string;
  /** Short name on the chip, for example "Opus 5.5". */
  short: string;
  /** One short line under the name. */
  note: string;
  mark: ModelMarkId;
  defaultEffort: Effort;
}

export type ContextKind = "code" | "sheet" | "pdf" | "notion" | "linear" | "figma";
