// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- The native store and Cloud replay fixtures use a real temporary directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { openRepositories } from "@concord-ai/concord-mcp/dist/db/index.js";
import { resolveStore } from "@concord-ai/concord-mcp/dist/workspaces/store.js";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  cloudReceiver,
  handleConcordMcp,
  localReceiver,
  readLocalMessage,
  threadIdentity,
  workspacePaths,
} from "./ConcordTransport.ts";

const temporary: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const path of temporary.splice(0)) NodeFS.rmSync(path, { recursive: true, force: true });
});

function fixture() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "concord-desktop-test-"));
  temporary.push(root);
  return {
    root,
    session: {
      workspace: workspacePaths(root, null),
      identity: threadIdentity(EnvironmentId.make("desktop"), ThreadId.make("thread"), "codex"),
    },
  };
}

function rpc(method: string, params: object = {}) {
  return new Request("http://127.0.0.1/mcp/concord", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

describe("Concord Desktop transports", () => {
  it("serves the bundled MCP and reads the same stable agent's local inbox after restart", async () => {
    const { root, session } = fixture();
    const hello = await handleConcordMcp(
      session,
      null,
      rpc("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      }),
    );
    expect(await hello.json()).toMatchObject({ result: { serverInfo: { name: "concord-mcp" } } });
    const tools = await handleConcordMcp(session, null, rpc("tools/list"));
    expect(await tools.json()).toMatchObject({
      result: {
        tools: expect.arrayContaining([expect.objectContaining({ name: "inspect_work" })]),
      },
    });

    const location = resolveStore(root, process.env);
    const repos = openRepositories(location.databasePath, location.project);
    try {
      repos.agents.upsert({ agentId: "sender", kind: "claude-code" });
      repos.agentMessages.create({
        messageId: "inbound",
        senderAgentId: "sender",
        recipientAgentId: session.identity.agentId,
        taskId: null,
        replyToMessageId: null,
        content: "Ready to review",
        expectsReply: true,
        idempotencyKey: "test-send",
      });
      const first = localReceiver(session);
      try {
        expect(first.take().map((message) => message.messageId)).toEqual(["inbound"]);
        expect(repos.agentMessages.get("inbound")?.status).toBe("delivered");
      } finally {
        first.release();
      }
      const restarted = localReceiver(session);
      try {
        expect(restarted.take().map((message) => message.messageId)).toEqual(["inbound"]);
        readLocalMessage(session, "inbound");
        expect(restarted.take()).toEqual([]);
        expect(repos.agentMessages.get("inbound")?.status).toBe("read");
      } finally {
        restarted.release();
      }
    } finally {
      repos.db.close();
    }
  });

  it("replays a Cloud drain until committed and renews reception beyond 30 minutes", async () => {
    const { root, session } = fixture();
    const agentId = "cd8d752f-03ca-4b03-9b52-2a40d63b4e33";
    const machineId = "8d1483f4-1531-40cb-96bd-bd3964ea4490";
    const drains: Array<{ drainKey: string; waitSeconds: number; session: string }> = [];
    let renewals = 0;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
      const path = new URL(input).pathname;
      if (path === "/v1/machines") return Response.json({ machine: { id: machineId } });
      if (path === "/v1/agents") return Response.json({ agent: { id: agentId } });
      if (path.endsWith("/endpoint/receiver")) {
        if (init.method === "PUT") renewals++;
        return Response.json({});
      }
      if (path.endsWith("/endpoint")) return Response.json({});
      if (path === "/v1/messages/drain" && typeof init.body === "string") {
        drains.push(JSON.parse(init.body));
        return Response.json({ messages: [] });
      }
      return Response.json({}, { status: 404 });
    });

    const receiver = cloudReceiver(root, session, {
      apiUrl: "https://cloud.invalid",
      machineKey: "machine",
      linkId: "login",
      bearer: () => Promise.resolve("test-token"),
    });
    const signal = new AbortController().signal;
    await receiver.take(signal, () => {});
    const replay = await receiver.take(signal, () => {});
    expect(drains).toHaveLength(2);
    expect(drains[1]).toMatchObject({
      drainKey: drains[0]?.drainKey,
      waitSeconds: 0,
      session: session.identity.agentId,
    });
    replay.commit();

    vi.setSystemTime(Date.now() + 91 * 60_000);
    const afterIdle = await receiver.take(signal, () => {});
    expect(drains[2]?.drainKey).not.toBe(drains[0]?.drainKey);
    expect(drains[2]?.waitSeconds).toBe(25);
    expect(renewals).toBe(2);
    afterIdle.commit();
    await receiver.release();
  });
});
