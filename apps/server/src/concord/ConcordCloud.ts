// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalDate:off -- Concord’s Promise-based OAuth client uses Node and the Fetch API.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import {
  fetchMeta,
  incompatibility,
  registerMachine,
} from "@concord-ai/concord-mcp/dist/cloud/client.js";
import { ensureMachineKey, type OAuthTokens } from "@concord-ai/concord-mcp/dist/cloud/settings.js";
import { requestTokens, type Bearer } from "@concord-ai/concord-mcp/dist/cloud/tokens.js";
import { VERSION } from "@concord-ai/concord-mcp/dist/version.js";
import { ConcordOperationError, type ConcordStatus } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { startBrowserLogin } from "./ConcordBrowserLogin.ts";

const CONCORD_API = "https://api.getconcord.ai";
const CREDENTIAL_SERVICE = "ai.getconcord.desktop";
const LINK_MARKER = "concord-cloud-linked";
const REFRESH_EARLY_MS = 60_000;

const SavedLogin = Schema.fromJsonString(
  Schema.Struct({
    machineKey: Schema.String,
    linkId: Schema.String,
    oauth: Schema.Struct({
      accessToken: Schema.String,
      refreshToken: Schema.String,
      expiresAt: Schema.Number,
      clientId: Schema.String,
      tokenEndpoint: Schema.String,
    }),
  }),
);
type SavedLogin = typeof SavedLogin.Type;
const decodeLogin = Schema.decodeUnknownSync(SavedLogin);
const encodeLogin = Schema.encodeSync(SavedLogin);

export interface ConcordCloudLink {
  readonly apiUrl: string;
  readonly machineKey: string;
  readonly linkId: string;
  readonly bearer: Bearer;
}

export class ConcordCloud extends Context.Service<
  ConcordCloud,
  {
    readonly status: Effect.Effect<ConcordStatus["connection"]>;
    readonly link: Effect.Effect<ConcordCloudLink | null, ConcordOperationError>;
    readonly startLogin: Effect.Effect<
      { readonly authorizationUrl: string },
      ConcordOperationError
    >;
    readonly signOut: Effect.Effect<void, ConcordOperationError>;
  }
>()("t3/concord/ConcordCloud") {}

const storageError = () => new ConcordOperationError({ reason: "credential_store" });
const cloudUnavailable = () => new ConcordOperationError({ reason: "cloud_unavailable" });

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const random = yield* SecureRandom.SecureRandom;
  const platform = yield* HostProcess.Platform;
  const scope = yield* Scope.Scope;
  const lock = yield* Semaphore.make(1);
  const profile = NodeCrypto.createHash("sha256")
    .update(config.stateDir)
    .digest("hex")
    .slice(0, 32);
  const credential = () =>
    import("@napi-rs/keyring").then(
      ({ AsyncEntry }) => new AsyncEntry(CREDENTIAL_SERVICE, profile),
    );

  let login: SavedLogin | null | undefined;
  let pending: AbortController | undefined;
  let needsSignIn = false;
  let refreshing: Promise<string> | undefined;

  const load = Effect.fn("ConcordCloud.load")(function* () {
    if (login !== undefined) return login;
    const marker = yield* secrets.get(LINK_MARKER).pipe(Effect.mapError(storageError));
    if (Option.isNone(marker)) {
      login = null;
      return login;
    }
    const saved = yield* Effect.tryPromise({
      try: async () => {
        const value = await (await credential()).getPassword();
        if (value == null) throw new Error("The Concord Cloud credential is missing.");
        return decodeLogin(value);
      },
      catch: storageError,
    });
    login = saved;
    return saved;
  });

  const save = (value: SavedLogin) =>
    Effect.tryPromise({
      try: async () => (await credential()).setPassword(encodeLogin(value)),
      catch: storageError,
    });

  // All receiver and MCP requests share one refresh, independent of any request's cancellation.
  const bearer =
    (linkId: string): Bearer =>
    async () => {
      const current = login;
      if (current == null || current.linkId !== linkId || needsSignIn) {
        throw new ConcordOperationError({ reason: "login_required" });
      }
      if (current.oauth.expiresAt - Date.now() > REFRESH_EARLY_MS) {
        return current.oauth.accessToken;
      }
      if (refreshing !== undefined) return refreshing;
      const attempt = (async () => {
        const oauth = await requestTokens(
          current.oauth,
          { grant_type: "refresh_token", refresh_token: current.oauth.refreshToken },
          (url, init) =>
            fetch(url, { ...init, redirect: "error" }).then((response) => {
              if (
                (response.status === 400 || response.status === 401) &&
                login?.linkId === linkId
              ) {
                needsSignIn = true;
              }
              return response;
            }),
        );
        if (login?.linkId !== linkId) {
          throw new ConcordOperationError({ reason: "login_required" });
        }
        const next = { ...current, oauth } satisfies SavedLogin;
        await (await credential()).setPassword(encodeLogin(next));
        if (login?.linkId !== linkId) {
          throw new ConcordOperationError({ reason: "login_required" });
        }
        login = next;
        return oauth.accessToken;
      })();
      refreshing = attempt;
      try {
        return await attempt;
      } finally {
        if (refreshing === attempt) refreshing = undefined;
      }
    };

  const link = Effect.fn("ConcordCloud.link")(function* () {
    const saved = yield* load().pipe(lock.withPermit);
    return saved === null
      ? null
      : {
          apiUrl: CONCORD_API,
          machineKey: saved.machineKey,
          linkId: saved.linkId,
          bearer: bearer(saved.linkId),
        };
  });

  const register = Effect.fn("ConcordCloud.register")(function* (
    oauth: OAuthTokens,
    signal: AbortSignal,
  ) {
    return yield* Effect.tryPromise({
      try: async () => {
        signal.throwIfAborted();
        const machineKey = ensureMachineKey(process.env, NodeCrypto.randomUUID);
        const result = await registerMachine(
          CONCORD_API,
          oauth.accessToken,
          {
            machineKey,
            name: NodeOS.hostname(),
            hostname: NodeOS.hostname(),
            platform,
            runtimeVersion: VERSION,
          },
          (url, init) =>
            fetch(url, {
              ...init,
              redirect: "error",
              signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
            }),
        );
        if (result !== "ok") throw new Error("Concord Cloud could not register this desktop.");
        return machineKey;
      },
      catch: cloudUnavailable,
    });
  });

  const startLogin = Effect.fn("ConcordCloud.startLogin")(function* () {
    if (pending !== undefined) {
      return yield* new ConcordOperationError({ reason: "login_in_progress" });
    }
    const metadata = yield* Effect.tryPromise({
      try: () => fetchMeta(CONCORD_API, (url, init) => fetch(url, { ...init, redirect: "error" })),
      catch: cloudUnavailable,
    });
    if (metadata.cliLogin === undefined || incompatibility(metadata) !== null) {
      return yield* cloudUnavailable();
    }
    // @effect-diagnostics-next-line abortControllerInEffect:off -- Sign-out can cancel the native browser callback after this RPC ends.
    const controller = new AbortController();
    const auth = yield* Effect.tryPromise({
      try: () => startBrowserLogin(metadata.cliLogin!, controller.signal),
      catch: cloudUnavailable,
    });
    pending = controller;
    const complete = Effect.gen(function* () {
      const oauth = yield* Effect.tryPromise({ try: () => auth.tokens, catch: cloudUnavailable });
      const machineKey = yield* register(oauth, controller.signal);
      yield* lock.withPermit(
        Effect.gen(function* () {
          if (controller.signal.aborted || pending !== controller) return;
          const linkId = yield* random.uuidV4();
          const value = { machineKey, oauth, linkId };
          const rotation = refreshing;
          if (rotation !== undefined) yield* Effect.promise(() => rotation.catch(() => undefined));
          yield* save(value);
          yield* secrets.set(LINK_MARKER, Uint8Array.of(1)).pipe(Effect.mapError(storageError));
          login = value;
          needsSignIn = false;
        }),
      );
    }).pipe(
      Effect.catch(() =>
        Effect.sync(() => {
          if (!controller.signal.aborted && pending === controller) needsSignIn = true;
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (pending === controller) pending = undefined;
          controller.abort();
        }),
      ),
    );
    yield* Effect.forkIn(complete, scope);
    return { authorizationUrl: auth.authorizationUrl };
  });

  const signOut = Effect.fn("ConcordCloud.signOut")(function* () {
    if (pending !== undefined) {
      pending.abort();
      pending = undefined;
      return;
    }
    const signedIn = yield* load().pipe(Effect.option);
    if (signedIn._tag === "Some" && signedIn.value === null) {
      needsSignIn = false;
      return;
    }
    // Invalidate the in-memory link and let a rotation already writing it settle before deleting.
    const previous = login;
    login = null;
    const rotation = refreshing;
    if (rotation !== undefined) yield* Effect.promise(() => rotation.catch(() => undefined));
    yield* Effect.tryPromise({
      try: async () => {
        await (await credential()).deleteCredential();
      },
      catch: storageError,
    }).pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          login = previous;
        }),
      ),
    );
    yield* secrets.remove(LINK_MARKER).pipe(Effect.mapError(storageError));
    needsSignIn = false;
  });

  yield* Effect.addFinalizer(() => Effect.sync(() => pending?.abort()));
  return ConcordCloud.of({
    status: Effect.gen(function* () {
      if (pending !== undefined) return "signing_in" as const;
      const saved = yield* load().pipe(Effect.option);
      if (needsSignIn || saved._tag === "None") return "reconnect" as const;
      return saved.value === null ? ("local" as const) : ("connected" as const);
    }).pipe(lock.withPermit),
    link: link(),
    startLogin: startLogin().pipe(lock.withPermit),
    signOut: signOut().pipe(lock.withPermit),
  });
});

export const layer = Layer.effect(ConcordCloud, make);
