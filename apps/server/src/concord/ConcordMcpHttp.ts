import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { parseBearerToken } from "../auth/EnvironmentAuth.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ConcordRuntime from "./ConcordRuntime.ts";

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const registry = yield* McpSessionRegistry.McpSessionRegistry;
    const concord = yield* ConcordRuntime.ConcordRuntime;
    return HttpRouter.add("*", "/mcp/concord", (request) =>
      Effect.gen(function* () {
        const token = parseBearerToken(request);
        const invocation = token === null ? undefined : yield* registry.resolve(token);
        if (invocation === undefined || invocation.thread.subagent) {
          return HttpServerResponse.empty({ status: 401 });
        }
        const web = yield* HttpServerRequest.toWeb(request);
        const response = yield* concord.mcp(
          invocation.thread.threadId,
          invocation.thread.providerInstanceId,
          web,
        );
        return HttpServerResponse.fromWeb(response);
      }).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 400 }))),
    );
  }),
);
