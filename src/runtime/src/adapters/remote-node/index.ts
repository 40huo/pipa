import type { AgentRuntimeAdapter } from "../../spi.ts";

export interface RemoteNodeAdapter extends AgentRuntimeAdapter {
  readonly kind: "remote-node";
  readonly id: `remote:${string}`;
  supports(runtimeId: string): boolean;
}
