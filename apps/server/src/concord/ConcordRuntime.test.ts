import { openRepositories } from "@concord-ai/concord-mcp/dist/db/index.js";
import { agentIdForSession } from "@concord-ai/concord-mcp/dist/domain/identity.js";
import { resolveStore } from "@concord-ai/concord-mcp/dist/workspaces/store.js";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  IsoDateTime,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import {
  applyToProjection,
  emptyProjection,
  threadShellFromProjection,
} from "../orchestration-v2/ProjectionStore.ts";
import { makeReplayServerConfig } from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ConcordCloud from "./ConcordCloud.ts";
import * as ConcordRuntime from "./ConcordRuntime.ts";
import { threadIdentity } from "./ConcordTransport.ts";

const providers = [
  { provider: "claudeAgent", kind: "claude-code" },
  { provider: "codex", kind: "codex" },
] as const;

it.effect.each(providers)("receives at the legacy $kind address while idle", ({ provider, kind }) =>
  Effect.gen(function* () {
    const now = DateTime.makeUnsafe("2026-12-02T00:00:00Z");
    const iso = IsoDateTime.make(DateTime.formatIso(now));
    const environmentId = EnvironmentId.make("desktop");
    const threadId = ThreadId.make(`${kind}-thread`);
    const projectId = ProjectId.make("project");
    const driver = ProviderDriverKind.make(provider);
    const instanceId = ProviderInstanceId.make(provider);
    const providerThreadId = ProviderThreadId.make("provider-thread");
    const nativeId = "88ab0a31-a361-4bf8-ad09-54af23539bdd";
    const modelSelection = { instanceId, model: provider };
    const eventBase = { threadId, occurredAt: now };
    const projection = yield* Ref.make(
      emptyProjection({
        ...eventBase,
        id: EventId.make("thread-created"),
        type: "thread.created",
        payload: {
          id: threadId,
          projectId,
          title: `Idle ${kind}`,
          providerInstanceId: instanceId,
          modelSelection,
          createdBy: "user",
          creationSource: "web",
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          deletedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
        },
      }),
    );
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const offer = (event: OrchestrationV2DomainEvent, sequence: number) =>
      Ref.update(projection, (current) => applyToProjection(current, event)).pipe(
        Effect.andThen(Queue.offer(events, { sequence, commandId: null, event })),
      );
    const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
      prefix: "concord-native-inbox-",
    });
    const store = resolveStore(root, {});
    const repos = yield* Effect.acquireRelease(
      Effect.sync(() => openRepositories(store.databasePath, store.project)),
      (value) => Effect.sync(() => value.db.close()),
    );
    const sent: ThreadManagement.ThreadManagementSendInput[] = [];
    const shell = Ref.get(projection).pipe(Effect.map(threadShellFromProjection));
    const serverConfig = yield* makeReplayServerConfig("concord-native-inbox");
    const runtimeLayer = ConcordRuntime.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ServerConfig.ServerConfig, serverConfig),
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(environmentId),
          }),
          Layer.mock(ConcordCloud.ConcordCloud)({
            link: Effect.succeed(null),
            status: Effect.succeed("local"),
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadShell: () => shell,
            getShellSnapshot: () =>
              shell.pipe(
                Effect.map((thread) => ({
                  schemaVersion: 1,
                  snapshotSequence: 1,
                  threads: [thread],
                  archivedThreads: [],
                })),
              ),
            getThreadRecords: () => Ref.get(projection),
            streamStoredEventsFrom: () => Stream.fromQueue(events),
          }),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            get: () =>
              Effect.succeedSome({
                projectId,
                title: "Project",
                workspaceRoot: root,
                hasCustomTitle: false,
                defaultModelSelection: null,
                defaultThreadEnvMode: null,
                autoPull: false,
                faviconPath: null,
                projectIcon: null,
                scripts: [],
                trackedFolders: [],
                pinnedAt: null,
                archivedAt: null,
                createdAt: iso,
                updatedAt: iso,
                deletedAt: null,
              }),
          }),
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            getInstance: () =>
              Effect.succeed({ enabled: true, driverKind: driver } as ProviderInstance),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            hasReceipt: (id) => Effect.sync(() => sent.some((input) => input.commandId === id)),
            sendToThread: (input) =>
              Effect.sync(() => {
                sent.push(input);
                return { delivery: "started" } as ThreadManagement.ThreadManagementSendResult;
              }),
          }),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const runtime = yield* ConcordRuntime.ConcordRuntime;
      const desktopAgent = threadIdentity(environmentId, threadId, kind).agentId;
      const nativeAgent = agentIdForSession(kind, nativeId);
      yield* runtime.start;
      yield* TestClock.adjust("2 seconds");
      assert.isDefined(repos.agentEndpoints.getByAgent(desktopAgent));
      assert.lengthOf(sent, 0);

      yield* offer(
        {
          ...eventBase,
          id: EventId.make("provider-ready"),
          type: "provider-thread.updated",
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: { driver, nativeId, strength: "strong" },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        2,
      );
      yield* TestClock.adjust("2 seconds");
      assert.isDefined(repos.agentEndpoints.getByAgent(nativeAgent));
      assert.equal((yield* runtime.status).listening, 1);

      repos.agents.upsert({ agentId: "codex-sender", kind: "codex" });
      repos.agentMessages.create({
        messageId: "peer-message",
        senderAgentId: "codex-sender",
        recipientAgentId: nativeAgent,
        taskId: null,
        replyToMessageId: null,
        content: "Hello while you are idle",
        expectsReply: false,
        idempotencyKey: "test-send",
      });
      yield* TestClock.adjust("4 seconds");
      assert.lengthOf(sent, 1);
      const [delivered] = sent;
      assert.isDefined(delivered);
      assert.equal(delivered.threadId, threadId);
      assert.equal(delivered.createdBy, "agent");
      assert.equal(delivered.mode, "queue");
      assert.include(delivered.text, "Hello while you are idle");

      yield* offer(
        {
          ...eventBase,
          id: EventId.make("turn-completed"),
          type: "run.updated",
          payload: {
            id: RunId.make("peer-run"),
            threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: delivered.messageId,
            rootNodeId: null,
            activeAttemptId: null,
            status: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        3,
      );
      yield* TestClock.adjust("2 seconds");
      assert.equal(repos.agentMessages.get("peer-message")?.status, "read");
      assert.lengthOf(sent, 1);
    }).pipe(Effect.provide(runtimeLayer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
