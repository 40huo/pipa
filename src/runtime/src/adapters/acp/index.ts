import type { AgentRuntimeAdapter } from "../../spi.ts";

// ACP 的传输和单次 Run 的 Bridge 由协议适配器提供。
export interface AcpRuntimeAdapter extends AgentRuntimeAdapter {
  readonly kind: "acp";
  readonly id: `acp:${string}`;
}
