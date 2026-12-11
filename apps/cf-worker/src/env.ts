import type {
  D1Database,
  DurableObjectNamespace,
  R2Bucket,
} from "@cloudflare/workers-types";

export interface Env {
  USER_D1: D1Database;
  R2: R2Bucket;
  USER_HUB: DurableObjectNamespace;
  PROJECT_DO: DurableObjectNamespace;
  MASTER_SECRET?: string;
  DEFAULT_TIMEZONE?: string;
}
