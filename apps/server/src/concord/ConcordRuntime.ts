import {
  agentIdForSession,
  type AgentIdentity,
} from "@concord-ai/concord-mcp/dist/domain/identity.js";
import {
  PEER_MESSAGE_TRUST,
  renderPeerMessage,
  type DeliverableMessage,
} from "@concord-ai/concord-mcp/dist/domain/pull-inbox.js";
import {
  CommandId,
  MessageId,
  isListedThreadLineage,
  type ConcordStatus,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ConcordCloud from "./ConcordCloud.ts";
import {
  cloudReceiver,
  handleConcordMcp,
  localReceiver,
  readCloudMessage,
  readLocalMessage,
  threadIdentity,
  workspacePaths,
  type ConcordSession,
} from "./ConcordTransport.ts";

const MESSAGE_NAMESPACE = "concord:";
const LOCAL_INTERVAL = "2 seconds";
const RETRY_INTERVAL = "5 seconds";

type Target = ConcordSession & { readonly thread: OrchestrationV2ThreadShell };

export class ConcordRuntime extends Context.Service<
  ConcordRuntime,
  {
    readonly status: Effect.Effect<ConcordStatus>;
    readonly start: Effect.Effect<void>;
    readonly mcp: (
      threadId: ThreadId,
      providerInstanceId: string,
      request: Request,
    ) => Effect.Effect<Response>;
  }
>()("t3/concord/ConcordRuntime") {}

class ConcordDeliveryError extends Schema.TaggedError<ConcordDeliveryError>()(
  "ConcordDeliveryError",
  { cause: Schema.Defect() },
) {}

const deliveryError = (cause: unknown) => new ConcordDeliveryError({ cause });

const isPaused = (thread: OrchestrationV2ThreadShell) => thread.latestRunStopRequested === true;
const unavailable = () => new Response("Concord is unavailable for this thread.", { status: 503 });

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const cloud = yield* ConcordCloud.ConcordCloud;
  const scope = yield* Scope.Scope;
  const receivers = new Map<
    ThreadId,
    {
      readonly key: string;
      readonly fiber: Fiber.Fiber<void>;
      readonly listening: ReadonlySet<string>;
    }
  >();
  let started = false;

  const targetFor = Effect.fn("ConcordRuntime.targetFor")(function* (threadId: ThreadId) {
    const thread = yield* orchestrator.getThreadShell(threadId);
    if (thread === null || thread.archivedAt !== null || !isListedThreadLineage(thread.lineage)) {
      return undefined;
    }
    const instance = yield* instances.getInstance(thread.providerInstanceId);
    const kind =
      instance?.driverKind === "claudeAgent"
        ? "claude-code"
        : instance?.driverKind === "codex"
          ? "codex"
          : undefined;
    if (!instance?.enabled || kind === undefined) return undefined;
    const project = yield* projects.get(thread.projectId);
    if (Option.isNone(project) || project.value.archivedAt !== null) return undefined;
    const workspace = yield* Effect.try({
      try: () => workspacePaths(project.value.workspaceRoot, thread.worktreePath),
      catch: deliveryError,
    });
    return { thread, workspace, identity: threadIdentity(environmentId, thread.id, kind) };
  });

  const nativeIdentityFor = Effect.fn("ConcordRuntime.nativeIdentityFor")(
    function* (thread: OrchestrationV2ThreadShell, kind: AgentIdentity["kind"]) {
      const activeId = thread.activeProviderThreadId;
      if (activeId === null) return undefined;
      const records = yield* orchestrator.getThreadRecords(thread.id, ["providerThreads"], {
        providerThreadIds: [activeId],
      });
      if (records.thread.activeProviderThreadId !== activeId) return undefined;
      const nativeRef = records.providerThreads.find(
        (candidate) =>
          candidate.id === activeId &&
          candidate.appThreadId === thread.id &&
          candidate.providerInstanceId === thread.providerInstanceId,
      )?.nativeThreadRef;
      if (
        nativeRef?.strength !== "strong" ||
        nativeRef.nativeId === null ||
        nativeRef.driver !== (kind === "claude-code" ? "claudeAgent" : "codex")
      ) {
        return undefined;
      }
      // Existing MCP installs and hooks address the provider's native session.
      return {
        agentId: agentIdForSession(kind, nativeRef.nativeId),
        kind,
        origin: "session",
      } satisfies AgentIdentity;
    },
    Effect.orElseSucceed(() => undefined),
  );

  const receive = Effect.fn("ConcordRuntime.receive")(function* (
    target: Target,
    listening: Set<string>,
    nativeIdentity?: AgentIdentity,
  ) {
    const id = target.thread.id;
    const session = nativeIdentity === undefined ? target : { ...target, identity: nativeIdentity };
    const agentId = session.identity.agentId;
    let local: ReturnType<typeof localReceiver> | undefined;
    let remote: ReturnType<typeof cloudReceiver> | undefined;

    const release = Effect.fn("ConcordRuntime.release")(function* () {
      if (local !== undefined) {
        const previous = local;
        local = undefined;
        yield* Effect.try({ try: previous.release, catch: deliveryError }).pipe(Effect.ignore);
      }
      if (remote !== undefined) {
        const previous = remote;
        remote = undefined;
        yield* Effect.tryPromise({ try: previous.release, catch: deliveryError }).pipe(
          Effect.ignore,
        );
      }
    });

    const deliver = Effect.fn("ConcordRuntime.deliver")(function* (
      batch: readonly DeliverableMessage[],
      linkId: string | null,
      source: string,
    ) {
      if (batch.length === 0) return;
      const thread = yield* orchestrator.getThreadShell(id);
      if (
        thread === null ||
        thread.archivedAt !== null ||
        thread.providerInstanceId !== target.thread.providerInstanceId ||
        isPaused(thread) ||
        (yield* cloud.link)?.linkId !== (linkId ?? undefined) ||
        (nativeIdentity !== undefined &&
          (yield* nativeIdentityFor(thread, session.identity.kind))?.agentId !== agentId)
      ) {
        return yield* deliveryError("Thread availability changed during delivery.");
      }

      const deliverySource =
        nativeIdentity === undefined ? source : `${source}/${encodeURIComponent(agentId)}`;
      yield* Effect.forEach(
        batch,
        (message) =>
          Effect.gen(function* () {
            const deliveryId = `${MESSAGE_NAMESPACE}${deliverySource}:${message.messageId}`;
            const commandId = CommandId.make(deliveryId);
            if (yield* threads.hasReceipt(commandId)) return;
            yield* threads.sendToThread({
              threadId: id,
              projectId: thread.projectId,
              commandId,
              messageId: MessageId.make(deliveryId),
              text: `${PEER_MESSAGE_TRUST}\n\n${renderPeerMessage(message)}`,
              attachments: [],
              mode: "queue",
              createdBy: "agent",
              creationSource: "server",
            });
          }),
        { discard: true },
      );
    });

    const next = Effect.gen(function* () {
      const link = yield* cloud.link;
      if (link === null) {
        if (remote !== undefined) yield* release();
        local ??= yield* Effect.try({ try: () => localReceiver(session), catch: deliveryError });
        const batch = yield* Effect.try({ try: local.take, catch: deliveryError });
        listening.add(agentId);
        yield* deliver(batch, null, "local");
        yield* Effect.sleep(LOCAL_INTERVAL);
        return;
      }

      if (remote?.linkId !== link.linkId) {
        yield* release();
        remote = cloudReceiver(config.stateDir, session, link);
      }
      const receiver = remote;
      const batch = yield* Effect.tryPromise({
        try: (signal) => receiver.take(signal, () => listening.add(agentId)),
        catch: deliveryError,
      });
      yield* deliver(batch.messages, link.linkId, batch.agentId);
      yield* Effect.try({ try: batch.commit, catch: deliveryError });
    });

    return yield* next.pipe(
      Effect.catch(() =>
        Effect.sync(() => listening.delete(agentId)).pipe(
          Effect.andThen(Effect.sleep(RETRY_INTERVAL)),
        ),
      ),
      Effect.forever,
      Effect.ensuring(
        release().pipe(Effect.ensuring(Effect.sync(() => listening.delete(agentId)))),
      ),
    );
  });

  const reconcile = Effect.fn("ConcordRuntime.reconcile")(function* (threadId: ThreadId) {
    const existing = receivers.get(threadId);
    const candidate = yield* targetFor(threadId).pipe(Effect.orElseSucceed(() => undefined));
    const target = candidate !== undefined && !isPaused(candidate.thread) ? candidate : undefined;
    const nativeIdentity =
      target === undefined
        ? undefined
        : yield* nativeIdentityFor(target.thread, target.identity.kind);
    const key =
      target === undefined
        ? undefined
        : [
            target.thread.providerInstanceId,
            target.workspace.repoRoot,
            target.workspace.checkoutRoot,
            nativeIdentity?.agentId,
          ].join("\0");
    if (existing !== undefined && existing.key === key) return;
    if (existing !== undefined) {
      receivers.delete(threadId);
      yield* Fiber.interrupt(existing.fiber);
    }
    if (key === undefined || target === undefined) return;
    const listening = new Set<string>();
    const tasks = [receive(target, listening)];
    if (nativeIdentity !== undefined) tasks.push(receive(target, listening, nativeIdentity));
    const fiber = yield* Effect.forkIn(
      Effect.all(tasks, { concurrency: "unbounded", discard: true }),
      scope,
    );
    receivers.set(threadId, { key, fiber, listening });
  });

  const refresh = Effect.fn("ConcordRuntime.refresh")(function* () {
    const snapshot = yield* orchestrator.getShellSnapshot({ location: "active" });
    const active = new Set(snapshot.threads.map((thread) => thread.id));
    for (const threadId of new Set([...active, ...receivers.keys()])) {
      yield* reconcile(threadId);
    }
    return snapshot.snapshotSequence;
  });

  const observe = Effect.gen(function* () {
    const afterSequence = yield* refresh();
    yield* orchestrator.streamStoredEventsFrom({ afterSequence }).pipe(
      Stream.runForEach(({ event }) => {
        if (
          event.type === "run.created" ||
          event.type === "provider-thread.updated" ||
          (event.type === "run.updated" && event.payload.status === "interrupted") ||
          event.type.startsWith("thread.")
        ) {
          return reconcile(event.threadId);
        }
        if (event.type === "run.updated" && event.payload.status === "completed") {
          const match = /^concord:([^:/]+)(?:\/([^:]+))?:(.+)$/.exec(event.payload.userMessageId);
          if (!match?.[1] || !match[3]) return Effect.void;
          const [, source, recipient, messageId] = match;
          return Effect.gen(function* () {
            const target = yield* targetFor(event.threadId);
            if (target === undefined) return;
            const identity =
              recipient === undefined
                ? target.identity
                : yield* nativeIdentityFor(target.thread, target.identity.kind);
            if (
              identity === undefined ||
              (recipient !== undefined && encodeURIComponent(identity.agentId) !== recipient)
            )
              return;
            const session = { ...target, identity };
            if (source === "local") {
              yield* Effect.try({
                try: () => readLocalMessage(session, messageId),
                catch: deliveryError,
              });
            } else {
              const link = yield* cloud.link;
              if (link === null) return;
              yield* Effect.tryPromise({
                try: () => readCloudMessage(session, link, source, messageId),
                catch: deliveryError,
              });
            }
          }).pipe(Effect.ignore, Effect.forkIn(scope), Effect.asVoid);
        }
        return Effect.void;
      }),
    );
  });

  return ConcordRuntime.of({
    start: Effect.gen(function* () {
      if (started) return;
      started = true;
      yield* Effect.forkIn(
        observe.pipe(
          Effect.catch(() => Effect.sleep(RETRY_INTERVAL)),
          Effect.forever,
        ),
        scope,
      );
    }),
    mcp: Effect.fn("ConcordRuntime.mcp")(function* (threadId, providerInstanceId, request) {
      const target = yield* targetFor(threadId);
      if (target === undefined || target.thread.providerInstanceId !== providerInstanceId) {
        return new Response("Concord is unavailable for this thread.", { status: 404 });
      }
      const link = yield* cloud.link;
      return yield* Effect.tryPromise({
        try: () => handleConcordMcp(target, link, request),
        catch: deliveryError,
      });
    }, Effect.orElseSucceed(unavailable)),
    status: Effect.gen(function* () {
      const connection = yield* cloud.status;
      const active = [...receivers.values()].filter(({ listening }) => listening.size > 0).length;
      return {
        connection,
        listening: active,
        reconnecting: receivers.size - active,
      };
    }),
  });
});

export const layer = Layer.effect(ConcordRuntime, make);
