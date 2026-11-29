/** Types and sample content for Agent approvals. Names, addresses and numbers are sample data. */

export type RiskLevel = "low" | "medium" | "high";
/** Built-in model marks. Anything else draws a neutral bot glyph. */
export type ModelProvider = "anthropic" | "openai" | "google";
/** Built-in tool marks. Anything else draws a neutral tool glyph. */
export type ToolBrand = "vercel" | "gmail" | "postgresql" | "linear" | "github" | "sentry" | "stripe";

export interface ApprovalAgent {
  id: string;
  name: string;
  /** Model name as shown, for example "Claude Opus 5.5". */
  model: string;
  provider?: ModelProvider;
}

export interface ApprovalTool {
  /** Stable permission id that rules match on, for example "vercel.deploy". */
  id: string;
  /** Product name, for example "Vercel". */
  name: string;
  /** The permission in a few words, for example "Deploy to production". Shown in the rules list. */
  action: string;
  brand?: ToolBrand;
}

export interface ApprovalArgument {
  key: string;
  label: string;
  value: string;
  /** Values can be edited before approving unless this is false. */
  editable?: boolean;
  /** Code, ids and paths render in the mono face. */
  mono?: boolean;
  /** Long values (an email body, a query) edit in a growing textarea. */
  multiline?: boolean;
}

export interface ApprovalRequest {
  id: string;
  agent: ApprovalAgent;
  tool: ApprovalTool;
  /** The call in plain words, shown large. Wrap code in backticks: "Run `vercel deploy --prod`". */
  title: string;
  /** A short label for the queue and the log, for example "Deploy northwind-web to production". */
  summary: string;
  /** The agent's one line reason. */
  reason: string;
  args: ApprovalArgument[];
  risk: RiskLevel;
  /** ISO time the request arrived. */
  requestedAt: string;
}

export type RuleScope = "agent" | "workspace";

export interface ApprovalRule {
  id: string;
  tool: ApprovalTool;
  scope: RuleScope;
  /** Set when scope is "agent". */
  agent?: { id: string; name: string };
  createdBy?: string;
  createdAt?: string;
}

export type DecisionOutcome = "approved" | "denied" | "allowed";

export interface ApprovalDecision {
  requestId: string;
  outcome: DecisionOutcome;
  /** Argument values as approved, edits included. */
  args: Record<string, string>;
  edited: boolean;
  /** Set when Always allow created a rule, or when a rule allowed the request. */
  ruleId?: string;
  decidedBy: string;
  decidedAt: string;
}

export interface ResolvedEntry {
  id: string;
  agentName: string;
  tool: ApprovalTool;
  summary: string;
  outcome: DecisionOutcome;
  edited?: boolean;
  /** A person's name, or "Rule" when a rule allowed it. */
  decidedBy: string;
  decidedAt: string;
}

export type RuleChange = { type: "added" | "removed"; rule: ApprovalRule };

/** Does this rule cover this request. */
export function ruleMatches(rule: ApprovalRule, request: ApprovalRequest) {
  return rule.tool.id === request.tool.id && (rule.scope === "workspace" || rule.agent?.id === request.agent.id);
}

/* Sample data. The demo clock reads 14:32 on 20 October 2026. */
export const DEMO_NOW = "2026-10-20T14:32:00";
const at = (time: string) => `2026-10-20T${time}:00`;

const agents = {
  deploy: { id: "deploy", name: "Deploy agent", model: "Claude Opus 5.5", provider: "anthropic" },
  support: { id: "support", name: "Support agent", model: "GPT-6 Luna", provider: "openai" },
  data: { id: "data", name: "Data agent", model: "Gemini 4 Argon", provider: "google" },
  triage: { id: "triage", name: "Triage agent", model: "Claude Haiku 5.5", provider: "anthropic" },
} as const satisfies Record<string, ApprovalAgent>;

const tools = {
  deploy: { id: "vercel.deploy", name: "Vercel", action: "Deploy to production", brand: "vercel" },
  email: { id: "gmail.send", name: "Gmail", action: "Send email", brand: "gmail" },
  sql: { id: "postgres.write", name: "PostgreSQL", action: "Write to billing-prod", brand: "postgresql" },
  close: { id: "linear.close", name: "Linear", action: "Close issues", brand: "linear" },
  pr: { id: "github.pr", name: "GitHub", action: "Open pull requests", brand: "github" },
  sentry: { id: "sentry.read", name: "Sentry", action: "Read issues", brand: "sentry" },
  refund: { id: "stripe.refund", name: "Stripe", action: "Issue refunds", brand: "stripe" },
} as const satisfies Record<string, ApprovalTool>;

export const demoRequests: ApprovalRequest[] = [
  {
    id: "req-deploy-web",
    agent: agents.deploy,
    tool: tools.deploy,
    title: "Run `vercel deploy --prod`",
    summary: "Deploy northwind-web to production",
    reason: "The preview passed all 214 checks and the release window opened at 14:00.",
    args: [
      { key: "project", label: "Project", value: "northwind-web", mono: true },
      { key: "commit", label: "Commit", value: "8f3c2a1 Ship pricing v3", mono: true, editable: false },
      { key: "target", label: "Target", value: "production", mono: true },
      { key: "regions", label: "Regions", value: "fra1, iad1", mono: true },
    ],
    risk: "high",
    requestedAt: at("14:30"),
  },
  {
    id: "req-email-dana",
    agent: agents.support,
    tool: tools.email,
    title: "Send an email with Gmail",
    summary: "Email dana@halcyon.studio about her refund",
    reason: "Dana asked for an update twice today, and the refund cleared in Stripe at 13:52.",
    args: [
      { key: "to", label: "To", value: "dana@halcyon.studio" },
      { key: "subject", label: "Subject", value: "Your refund for order #48213" },
      { key: "body", label: "Body", value: "Hi Dana, I have refunded $129.00 to your Visa ending 4242. It usually arrives in 5 to 10 business days.", multiline: true },
    ],
    risk: "medium",
    requestedAt: at("14:27"),
  },
  {
    id: "req-sql-plans",
    agent: agents.data,
    tool: tools.sql,
    title: "`UPDATE` 1,284 rows in PostgreSQL",
    summary: "Move 1,284 legacy plans to team",
    reason: "Moves legacy team plans to the new plan before the 02:00 billing run.",
    args: [
      { key: "database", label: "Database", value: "billing-prod", mono: true, editable: false },
      { key: "statement", label: "Statement", value: "UPDATE subscriptions SET plan = 'team' WHERE plan = 'team_legacy';", mono: true, multiline: true },
      { key: "rows", label: "Rows", value: "1,284", editable: false },
    ],
    risk: "high",
    requestedAt: at("14:21"),
  },
  {
    id: "req-deploy-docs",
    agent: agents.deploy,
    tool: tools.deploy,
    title: "Run `vercel deploy --prod`",
    summary: "Deploy northwind-docs to production",
    reason: "The pricing v3 docs are reviewed and should ship with the web release.",
    args: [
      { key: "project", label: "Project", value: "northwind-docs", mono: true },
      { key: "commit", label: "Commit", value: "c41d9e7 Update pricing pages", mono: true, editable: false },
      { key: "target", label: "Target", value: "production", mono: true },
      { key: "regions", label: "Regions", value: "fra1", mono: true },
    ],
    risk: "medium",
    requestedAt: at("14:19"),
  },
  {
    id: "req-close-web",
    agent: agents.triage,
    tool: tools.close,
    title: "Close 6 issues in Linear",
    summary: "Close 6 duplicates of WEB-398",
    reason: "All six report the Safari checkout bug that WEB-398 fixed in v2.14.",
    args: [
      { key: "issues", label: "Issues", value: "WEB-412, WEB-418, WEB-421, WEB-427, WEB-433, WEB-440", mono: true },
      { key: "state", label: "Close as", value: "Duplicate of WEB-398" },
      { key: "comment", label: "Comment", value: "Fixed by WEB-398, shipped in v2.14." },
    ],
    risk: "low",
    requestedAt: at("14:16"),
  },
];

export const demoRules: ApprovalRule[] = [
  { id: "rule-github-pr", tool: tools.pr, scope: "agent", agent: { id: agents.deploy.id, name: agents.deploy.name }, createdBy: "Marcus Johnson", createdAt: at("09:12") },
  { id: "rule-sentry-read", tool: tools.sentry, scope: "workspace", createdBy: "Emma Collins", createdAt: at("10:40") },
];

export const demoResolved: ResolvedEntry[] = [
  { id: "log-refund", agentName: agents.support.name, tool: tools.refund, summary: "Refund $129.00 on order #48213", outcome: "approved", decidedBy: "Emma Collins", decidedAt: at("13:52") },
  { id: "log-events", agentName: agents.data.name, tool: tools.sql, summary: "Delete events older than January 2025", outcome: "denied", decidedBy: "Marcus Johnson", decidedAt: at("13:41") },
  { id: "log-sentry", agentName: agents.triage.name, tool: tools.sentry, summary: "Read 14 issues in northwind-web", outcome: "allowed", decidedBy: "Rule", decidedAt: at("13:30") },
  { id: "log-pr", agentName: agents.deploy.name, tool: tools.pr, summary: "Open pull request #2143", outcome: "allowed", decidedBy: "Rule", decidedAt: at("12:58") },
  { id: "log-api", agentName: agents.deploy.name, tool: tools.deploy, summary: "Deploy northwind-api to production", outcome: "approved", edited: true, decidedBy: "Emma Collins", decidedAt: at("11:20") },
  { id: "log-invoice", agentName: agents.support.name, tool: tools.email, summary: "Email leo@brightpath.io about invoice 1042", outcome: "denied", decidedBy: "Emma Collins", decidedAt: at("10:05") },
];

/** The simulated session drops the first approval of this request, to show the error state. */
export const DEMO_FAIL_ONCE = "req-sql-plans";
