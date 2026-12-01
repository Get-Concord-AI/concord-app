// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalDate:off -- Bridge to the pinned Concord MCP package’s native, synchronous store and Fetch APIs.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import { connectCloud, createCloudProxyServer } from "@concord-ai/concord-mcp/dist/cloud/proxy.js";
import {
  MAX_WAIT_SECONDS,
  asCloudAgent,
  connectPullEndpoint,
  drainCloud,
  releaseReceiver,
  renewReceiver,
  takeDrainKey,
  toDeliverables,
  type CloudAgentRef,
  type CloudRuntime,
} from "@concord-ai/concord-mcp/dist/cloud/runtime.js";
import { machineProjectKey } from "@concord-ai/concord-mcp/dist/cloud/target.js";
import {
  findCheckoutRoot,
  resolveExplicitRepoRoot,
} from "@concord-ai/concord-mcp/dist/config/paths.js";
import { registerPullEndpoint } from "@concord-ai/concord-mcp/dist/cli/commands/inbox.js";
import { openRepositories } from "@concord-ai/concord-mcp/dist/db/index.js";
import { type AgentIdentity } from "@concord-ai/concord-mcp/dist/domain/identity.js";
import { toDeliverable } from "@concord-ai/concord-mcp/dist/domain/pull-inbox.js";
import { createServer } from "@concord-ai/concord-mcp/dist/server.js";
import { ensureAgentRegistered } from "@concord-ai/concord-mcp/dist/tools/register-agent.js";
import {
  GENERAL_PROJECT,
  gitOriginRemote,
  isRepository,
  repositoryProjectKey,
  resolveStore,
} from "@concord-ai/concord-mcp/dist/workspaces/store.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts";

import { type ConcordCloudLink } from "./ConcordCloud.ts";

const receiverSeconds = 90;
const receiveCapability = {
  transport: "pull",
  reach: ["busy", "idle"],
  operations: ["pull"],
} as const;

export type ConcordHarness = "codex" | "claude-code";

export function workspacePaths(projectRoot: string, worktreePath: string | null) {
  const repoRoot = resolveExplicitRepoRoot(projectRoot);
  return { repoRoot, checkoutRoot: worktreePath ?? findCheckoutRoot(projectRoot) };
}

export function threadIdentity(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  kind: ConcordHarness,
): AgentIdentity {
  const id = NodeCrypto.createHash("sha256")
    .update(environmentId)
    .update("\0")
    .update(threadId)
    .digest("hex");
  return { agentId: `desktop:${id.slice(0, 24)}`, kind, origin: "session" };
}

export type ConcordWorkspace = ReturnType<typeof workspacePaths>;

export interface ConcordSession {
  readonly workspace: ConcordWorkspace;
  readonly identity: AgentIdentity;
}

function withLocalRepositories<T>(
  workspace: ConcordWorkspace,
  use: (repos: ReturnType<typeof openRepositories>) => T,
): T {
  const store = resolveStore(workspace.repoRoot, process.env);
  const repos = openRepositories(store.databasePath, store.project, workspace.checkoutRoot);
  try {
    return use(repos);
  } finally {
    repos.db.close();
  }
}

export function localReceiver({ identity, workspace }: ConcordSession) {
  const store = resolveStore(workspace.repoRoot, process.env);
  const repos = openRepositories(store.databasePath, store.project, workspace.checkoutRoot);
  return {
    take() {
      ensureAgentRegistered(repos, identity, workspace.checkoutRoot);
      registerPullEndpoint(repos, identity.agentId, identity.kind, Date.now(), receiveCapability);
      const endpoint = repos.agentEndpoints.getByAgent(identity.agentId);
      if (endpoint !== undefined) {
        repos.agentEndpoints.heartbeatReceiver(
          endpoint.endpointId,
          new Date(Date.now() + receiverSeconds * 1000).toISOString(),
        );
      }
      repos.agentMessages.claimPendingForRecipient(identity.agentId, identity.kind, {
        session: identity.agentId,
        via: "monitor",
      });
      return repos.agentMessages
        .listUnreadForSession(identity.agentId, identity.agentId)
        .map(toDeliverable);
    },
    release() {
      try {
        const endpoint = repos.agentEndpoints.getByAgent(identity.agentId);
        if (endpoint !== undefined) repos.agentEndpoints.clearReceiver(endpoint.endpointId);
      } finally {
        repos.db.close();
      }
    },
  };
}

export function readLocalMessage({ identity, workspace }: ConcordSession, messageId: string) {
  withLocalRepositories(workspace, (repos) => {
    repos.agentMessages.markRead(identity.agentId, identity.agentId, [messageId], "turn_completed");
  });
}

function cloudWorkspace(workspace: ConcordWorkspace, link: ConcordCloudLink) {
  return {
    ...workspace,
    apiUrl: link.apiUrl,
    machineKey: link.machineKey,
    bearer: link.bearer,
    projectKey: isRepository(workspace.repoRoot)
      ? (repositoryProjectKey(workspace.repoRoot, gitOriginRemote) ??
        machineProjectKey(link.machineKey, workspace.repoRoot))
      : GENERAL_PROJECT,
  };
}

export function cloudReceiver(
  stateDir: string,
  { identity, workspace }: ConcordSession,
  link: ConcordCloudLink,
) {
  const runtime: CloudRuntime = {
    ...cloudWorkspace(workspace, link),
    // Cache keys, including outstanding drain tickets, belong to the signed-in account.
    repoRoot: NodePath.join(stateDir, "concord-cloud", link.linkId),
    fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
  };
  let agent: CloudAgentRef | undefined;
  let renewAt = 0;

  const take = (signal: AbortSignal, onListening: () => void) => {
    const scopedRuntime: CloudRuntime = {
      ...runtime,
      fetch: (input, init) => {
        const isDrain = new URL(input).pathname === "/v1/messages/drain";
        // MCP 0.26.0 doesn't send a session on its CLI drain. The app uses a
        // stable session so it can report the provider's eventual read.
        const body =
          isDrain && typeof init?.body === "string"
            ? JSON.stringify({
                ...JSON.parse(init.body),
                session: identity.agentId,
                via: "monitor",
              })
            : init?.body;
        return runtime.fetch(input, {
          ...init,
          ...(body === undefined ? {} : { body }),
          signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
        });
      },
    };
    return asCloudAgent(
      scopedRuntime,
      { agentKey: identity.agentId, kind: identity.kind },
      async (ref) => {
        if (agent?.agentId !== ref.agentId) {
          await connectPullEndpoint(scopedRuntime, ref, identity.agentId, identity.kind, [
            "pull",
            "busy",
            "idle",
          ]);
          agent = ref;
          renewAt = 0;
        }
        if (Date.now() >= renewAt) {
          await renewReceiver(scopedRuntime, ref, receiverSeconds);
          renewAt = Date.now() + 30_000;
        }
        onListening();
        const ticket = takeDrainKey(
          { ...runtime, repoRoot: NodePath.join(stateDir, "concord-replay", ref.agentId) },
          identity.agentId,
        );
        const messages = await drainCloud(
          scopedRuntime,
          ref,
          ticket.key,
          ticket.replay ? 0 : MAX_WAIT_SECONDS,
          signal,
        );
        return { agentId: ref.agentId, messages: toDeliverables(messages), commit: ticket.finish };
      },
    );
  };

  return {
    linkId: link.linkId,
    take,
    release: () => (agent === undefined ? Promise.resolve() : releaseReceiver(runtime, agent)),
  };
}

export async function readCloudMessage(
  { identity, workspace }: ConcordSession,
  link: ConcordCloudLink,
  agentId: string,
  messageId: string,
) {
  const context = cloudWorkspace(workspace, link);
  const response = await fetch(new URL("/v1/messages/read", context.apiUrl), {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${await link.bearer()}`,
      "X-Concord-Machine": context.machineKey,
      "X-Concord-Project": context.projectKey,
    },
    body: JSON.stringify({
      agentId,
      session: identity.agentId,
      reads: [{ messageId, evidence: "turn_completed" }],
    }),
  });
  if (!response.ok) throw new Error("Concord Cloud did not accept a read receipt.");
  await response.body?.cancel();
}

export async function handleConcordMcp(
  session: ConcordSession,
  link: ConcordCloudLink | null,
  request: Request,
): Promise<Response> {
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  if (link !== null) {
    const cloud = { ...cloudWorkspace(session.workspace, link), identity: session.identity };
    let client: ReturnType<typeof connectCloud> | undefined;
    const server = createCloudProxyServer(cloud, () => {
      client = connectCloud(cloud, (input, init) =>
        fetch(input, {
          ...init,
          redirect: "error",
          signal: AbortSignal.any([request.signal, AbortSignal.timeout(45_000)]),
        }),
      );
      return client;
    });
    try {
      await server.connect(transport);
      return await transport.handleRequest(request);
    } finally {
      await server.close();
      await client?.then((value) => value.close()).catch(() => undefined);
    }
  }

  const { workspace, identity } = session;
  const store = resolveStore(workspace.repoRoot, process.env);
  const repos = openRepositories(store.databasePath, store.project, workspace.checkoutRoot);
  try {
    ensureAgentRegistered(repos, identity, workspace.checkoutRoot);
    const server = createServer(repos, { identity });
    try {
      await server.connect(transport);
      return await transport.handleRequest(request);
    } finally {
      await server.close();
    }
  } finally {
    repos.db.close();
  }
}
