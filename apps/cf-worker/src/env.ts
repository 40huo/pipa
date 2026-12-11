import type {
  D1Database,
  DurableObjectNamespace,
  Fetcher,
  R2Bucket,
} from "@cloudflare/workers-types";

export interface Env {
  USER_D1: D1Database;
  R2: R2Bucket;
  USER_HUB: DurableObjectNamespace;
  PROJECT_DO: DurableObjectNamespace;
  SANDBOX_RUNNER?: Fetcher;
  MASTER_SECRET?: string;
  WEBHOOK_SECRET?: string;
  TELEGRAM_SECRET?: string;
  DEFAULT_TIMEZONE?: string;
  /** 默认模型标识，如 "anthropic/claude-sonnet-4-5" 或 "deepseek/deepseek-chat" */
  DEFAULT_MODEL?: string;
  ANTHROPIC_API_KEY?: string;
  OPENAI_API_KEY?: string;
  DEEPSEEK_API_KEY?: string;
  GEMINI_API_KEY?: string;
  CLOUDFLARE_AI_GATEWAY_API_KEY?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_AI_GATEWAY_ID?: string;
}
