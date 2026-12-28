// AI-Native Teach-a-Task 轻量轨迹录制器：代码只机械落盘轨迹到 bb://scratch/，总结技能与编写脚本全部交由 LLM Focus
import type { UnifiedBlackboard } from "./blackboard.ts";
import { slugify } from "./workspace.ts";
import { ulid } from "ulid";

export interface TeachStep {
  kind: "navigate" | "click" | "type" | "api_call" | "note";
  target?: string;
  value?: string;
  detail?: string;
  ts?: number;
}

export interface TeachTraceSession {
  id: string;
  title: string;
  skillSlug: string;
  projectId: string;
  traceUri: string;
  steps: TeachStep[];
}

export class TeachRecorderService {
  private readonly bb: UnifiedBlackboard;
  private readonly now: () => number;

  constructor(bb: UnifiedBlackboard, now: () => number = () => Date.now()) {
    this.bb = bb;
    this.now = now;
  }

  private renderTrace(session: TeachTraceSession): string {
    const lines = [
      `# 示教轨迹：${session.title}`,
      "",
      `- trace_id: ${session.id}`,
      `- project_id: ${session.projectId}`,
      `- suggested_skill_uri: bb://skills/${session.skillSlug}.md`,
      "",
      "## 操作步骤",
      "",
    ];
    if (session.steps.length === 0) {
      lines.push("（等待录制操作步骤...）");
    } else {
      session.steps.forEach((s, idx) => {
        const parts = [`${idx + 1}. **${s.kind}**`];
        if (s.target) parts.push(`\`${s.target}\``);
        if (s.value) parts.push(`= ${JSON.stringify(s.value)}`);
        if (s.detail) parts.push(`— ${s.detail}`);
        lines.push(parts.join(" "));
      });
    }
    return lines.join("\n");
  }

  async start(input: { title: string; projectId: string; id?: string }): Promise<TeachTraceSession> {
    const id = input.id ?? ulid().toLowerCase();
    const skillSlug = slugify(input.title);
    const traceUri = `bb://scratch/demo-${id}.md`;
    const session: TeachTraceSession = {
      id,
      title: input.title,
      skillSlug,
      projectId: input.projectId,
      traceUri,
      steps: [],
    };
    await this.bb.write({
      uri: traceUri,
      title: `示教轨迹：${input.title}`,
      body: this.renderTrace(session),
      tags: ["scratch", "teach-trace", `project:${input.projectId}`],
      updatedBy: "human",
    });
    return session;
  }

  async appendStep(traceUri: string, step: TeachStep): Promise<{ uri: string; rev: number }> {
    const existing = await this.bb.read(traceUri);
    if (!existing) {
      throw new Error(`未找到示教轨迹：${traceUri}`);
    }
    const ts = step.ts ?? this.now();
    const parts = [`- [${new Date(ts).toISOString()}] **${step.kind}**`];
    if (step.target) parts.push(`\`${step.target}\``);
    if (step.value) parts.push(`= ${JSON.stringify(step.value)}`);
    if (step.detail) parts.push(`— ${step.detail}`);

    const nextBody = `${existing.entry.body.replace("（等待录制操作步骤...）", "").trimEnd()}\n${parts.join(" ")}\n`;
    const res = await this.bb.write({
      uri: traceUri,
      title: existing.entry.title,
      body: nextBody,
      tags: existing.entry.tags,
      expectedRev: existing.entry.rev,
      updatedBy: "human",
    });
    if (!res.ok) {
      throw new Error(`写入示教步骤冲突：${traceUri}`);
    }
    return { uri: res.entry.uri, rev: res.entry.rev };
  }

  /** 结束录制并生成投递给普通 Focus 的 AI-Native 技能提炼指令 */
  buildDistillPrompt(input: { traceUri: string; title: string; skillSlug?: string }): {
    traceUri: string;
    skillUri: string;
    prompt: string;
  } {
    const slug = input.skillSlug ?? slugify(input.title);
    const skillUri = `bb://skills/${slug}.md`;
    const prompt = [
      `用户刚演示完成了一个可复用流程「${input.title}」，原始操作轨迹保存在 ${input.traceUri}。`,
      `请调用 bb_read 读取该轨迹，并将其提炼为一份清晰可复用的技能文档写入 ${skillUri}（标签包含 "skill"）：`,
      `1. 总结触发条件、输入参数与预期结果；`,
      `2. 若可由简洁的 HTTP API 或确定性脚本稳定复现，请在文档中附带可执行代码段；`,
      `3. 写明若未来目标页面/接口改版时的降级操作步骤。`,
    ].join("\n");
    return { traceUri: input.traceUri, skillUri, prompt };
  }
}
