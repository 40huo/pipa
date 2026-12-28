// 一键数据主权导出包：纯 Markdown + 完整结构化 JSON 归档（支持 JSON 与零依赖 .tar.gz 压缩包）
import { portableRole, portableSkill } from "@pipa/core";
import type { PipaLocalOrchestrator } from "./orchestrator.ts";

export interface ExportBundlePayload {
  schemaVersion: "pipa-v3-export-1";
  exportedAt: string;
  projects: unknown[];
  tasks: unknown[];
  roles: unknown[];
  skills: unknown[];
  taskRuns: unknown[];
  docs: Array<{
    uri: string;
    title: string;
    body: string;
    tags: string[];
    rev: number;
    contentHash: string;
    projectId: string | null;
    docKind: string;
    updatedBy: string;
    updatedAt: number;
  }>;
  docRevisions: unknown[];
  docComments: unknown[];
  reportCadences: unknown[];
  reports: unknown[];
  reviewRules: unknown[];
  schedules: unknown[];
  actionGates: unknown[];
  executionReceipts: unknown[];
  subscriptions: unknown[];
}

export async function buildExportBundle(orch: PipaLocalOrchestrator): Promise<ExportBundlePayload> {
  const [
    projects,
    tasks,
    taskRuns,
    docRows,
    docRevisions,
    docComments,
    reportCadences,
    reports,
    reviewRules,
    schedules,
    actionGates,
    executionReceipts,
    subscriptions,
  ] = await Promise.all([
    orch.workspace.listProjects(),
    orch.workspace.listTasks(),
    orch.taskRuns.listRuns({ limit: 5000 }),
    orch.db.query<Record<string, unknown>>(`SELECT * FROM bb_entries ORDER BY uri ASC`),
    orch.db.query<Record<string, unknown>>(`SELECT * FROM bb_revisions ORDER BY uri ASC, rev ASC`),
    orch.db.query<Record<string, unknown>>(`SELECT * FROM doc_comments ORDER BY created_at ASC`),
    orch.reports.listCadences(),
    orch.reports.listReports(),
    orch.rules.list(),
    orch.db.query<Record<string, unknown>>(`SELECT * FROM schedules ORDER BY created_at ASC`),
    orch.db.query<Record<string, unknown>>(`SELECT * FROM action_gates ORDER BY created_at ASC`),
    orch.receipts.list(),
    orch.bb.listSubscriptions(),
  ]);

  const docs = docRows.map((r) => ({
    uri: String(r.uri),
    title: String(r.title),
    body: String(r.body),
    tags: (() => {
      try {
        return JSON.parse(String(r.tags ?? "[]")) as string[];
      } catch {
        return [];
      }
    })(),
    rev: Number(r.rev),
    contentHash: String(r.content_hash),
    projectId: r.project_id ? String(r.project_id) : null,
    docKind: String(r.doc_kind ?? "global"),
    updatedBy: String(r.updated_by),
    updatedAt: Number(r.updated_at),
  }));

  return {
    schemaVersion: "pipa-v3-export-1",
    exportedAt: new Date().toISOString(),
    projects,
    tasks,
    roles: (await orch.agents.listRoles()).map(r => ({ id: r.id, ...portableRole(r), skillIds: r.skillIds })),
    skills: (await orch.agents.listSkills()).map(s => ({ id: s.id, ...portableSkill(s) })),
    taskRuns,
    docs,
    docRevisions,
    docComments,
    reportCadences,
    reports,
    reviewRules,
    schedules,
    actionGates,
    executionReceipts,
    subscriptions,
  };
}

function writeOctal(buf: Uint8Array, offset: number, length: number, value: number): void {
  const str = value.toString(8).padStart(length - 1, "0");
  for (let i = 0; i < str.length && i < length - 1; i++) {
    buf[offset + i] = str.charCodeAt(i);
  }
  buf[offset + length - 1] = 0;
}

function writeAscii(buf: Uint8Array, offset: number, length: number, text: string): void {
  const bytes = new TextEncoder().encode(text);
  for (let i = 0; i < bytes.length && i < length; i++) {
    buf[offset + i] = bytes[i]!;
  }
}

function makeTarArchive(files: Array<{ path: string; content: Uint8Array }>): Uint8Array<ArrayBuffer> {
  const chunks: Uint8Array[] = [];
  const nowSec = Math.floor(Date.now() / 1000);

  for (const file of files) {
    const header = new Uint8Array(512);
    const cleanPath = file.path.replace(/^\/+/, "").slice(0, 99);
    writeAscii(header, 0, 100, cleanPath);
    writeOctal(header, 100, 8, 0o644);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, file.content.length);
    writeOctal(header, 136, 12, nowSec);
    // 校验和字段先填 8 个空格
    for (let i = 148; i < 156; i++) header[i] = 0x20;
    header[156] = "0".charCodeAt(0);
    writeAscii(header, 257, 6, "ustar");
    writeAscii(header, 263, 2, "00");

    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i]!;
    writeOctal(header, 148, 7, sum);
    header[155] = 0x20;

    chunks.push(header);
    chunks.push(file.content);
    const pad = (512 - (file.content.length % 512)) % 512;
    if (pad > 0) chunks.push(new Uint8Array(pad));
  }

  // tar 结束双 512 字节零块
  chunks.push(new Uint8Array(1024));

  const totalLen = chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(new ArrayBuffer(totalLen));
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

/** 生成包含 Markdown 文档树与完整 JSON 账本的 .tar.gz 数据主权导出包（不含密钥与本机凭证） */
export async function buildExportTarGz(orch: PipaLocalOrchestrator): Promise<Uint8Array> {
  const bundle = await buildExportBundle(orch);
  const enc = new TextEncoder();
  const files: Array<{ path: string; content: Uint8Array }> = [
    {
      path: "README.md",
      content: enc.encode(
        [
          "# PiPa v3 数据主权导出包",
          "",
          `- 导出时间：${bundle.exportedAt}`,
          `- 项目数：${bundle.projects.length}`,
          `- 任务数：${bundle.tasks.length}`,
          `- 执行留档（task_runs）：${bundle.taskRuns.length}`,
          `- 文档数：${bundle.docs.length}`,
          `- 周期汇报数：${bundle.reports.length}`,
          `- 汇报口径规则：${bundle.reviewRules.length}`,
          "",
          "所有文档均以纯 Markdown 保存在 `docs/` 目录，全量结构化账本位于 `data/export.json`。",
          "本导出包不包含任何 LLM API Key 或 IM Webhook 密钥。",
          "",
        ].join("\n"),
      ),
    },
    {
      path: "data/export.json",
      content: enc.encode(JSON.stringify(bundle, null, 2)),
    },
  ];

  for (const doc of bundle.docs) {
    const rel = doc.uri.replace(/^bb:\/\//, "").replace(/^\/+/, "");
    const safeRel = rel.endsWith(".md") ? rel : `${rel}.md`;
    const frontmatter = [
      "---",
      `uri: ${doc.uri}`,
      `title: ${JSON.stringify(doc.title)}`,
      `rev: ${doc.rev}`,
      `sha256: ${doc.contentHash}`,
      `doc_kind: ${doc.docKind}`,
      `tags: ${JSON.stringify(doc.tags)}`,
      `updated_by: ${doc.updatedBy}`,
      "---",
      "",
      doc.body,
    ].join("\n");
    files.push({ path: `docs/${safeRel}`, content: enc.encode(frontmatter) });
  }

  const tarBytes = makeTarArchive(files);
  return Bun.gzipSync(tarBytes);
}
