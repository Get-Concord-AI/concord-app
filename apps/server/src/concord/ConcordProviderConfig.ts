// @effect-diagnostics nodeBuiltinImport:off -- Synchronous hashing keeps the same identity at provider startup and in the receiver.
import * as NodeCrypto from "node:crypto";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

export const DESKTOP_CONCORD_MCP_SERVER = "concord-desktop";
export const STANDALONE_CONCORD_MCP_NAMES: ReadonlyArray<string> = ["concord", "concord-mcp"];

export function desktopConcordAgentId(environmentId: EnvironmentId, threadId: ThreadId): string {
  const id = NodeCrypto.createHash("sha256")
    .update(environmentId)
    .update("\0")
    .update(threadId)
    .digest("hex");
  return `desktop:${id.slice(0, 24)}`;
}
