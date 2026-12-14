import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

export type ConcordHarness = "codex" | "claude-code";

export function concordHarnessForDriver(driver: string | undefined): ConcordHarness | undefined {
  if (driver === "codex") return "codex";
  if (driver === "claudeAgent") return "claude-code";
  return undefined;
}

/** The stable address used by the thread's receiver and shown to clients. */
export function desktopConcordAgentId(environmentId: EnvironmentId, threadId: ThreadId): string {
  const hash = bytesToHex(sha256(utf8ToBytes(`${environmentId}\0${threadId}`)));
  return `desktop:${hash.slice(0, 24)}`;
}
