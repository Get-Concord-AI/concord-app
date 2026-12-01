// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- OAuth uses Concord Cloud’s loopback callback protocol and Web fetch API.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import { type CliLogin } from "@concord-ai/concord-mcp/dist/cloud/client.js";
import { requestTokens } from "@concord-ai/concord-mcp/dist/cloud/tokens.js";

const LOGIN_TIMEOUT_MS = 5 * 60_000;

export async function startBrowserLogin(login: CliLogin, signal: AbortSignal) {
  const authorizationUrl = new URL(login.authorizationEndpoint);
  const tokenUrl = new URL(login.tokenEndpoint);
  const redirectUrl = new URL(login.redirectUri);
  if ([authorizationUrl, tokenUrl, redirectUrl].some((url) => url.protocol !== "https:")) {
    throw new Error("Concord Cloud did not return HTTPS sign-in endpoints.");
  }

  const deadline = AbortSignal.any([signal, AbortSignal.timeout(LOGIN_TIMEOUT_MS)]);
  const verifier = NodeCrypto.randomBytes(32).toString("base64url");
  const nonce = NodeCrypto.randomBytes(24).toString("base64url");
  const received = Promise.withResolvers<string>();
  const server = NodeHttp.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method !== "GET" || url.pathname !== "/callback") {
      response.writeHead(404).end();
      return;
    }
    if (url.searchParams.get("state") !== authorizationUrl.searchParams.get("state")) {
      response.writeHead(400).end("This request does not match the Concord Desktop sign-in.");
      return;
    }
    const code = url.searchParams.get("code");
    const completed = code !== null && !url.searchParams.has("error");
    response
      .writeHead(completed ? 200 : 400, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      })
      .end(
        completed
          ? "Return to Concord Desktop to finish signing in."
          : "Concord Cloud sign-in was cancelled.",
      );
    if (completed) received.resolve(code);
    else received.reject(new Error("Concord Cloud sign-in was cancelled."));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("Could not open the Concord Desktop sign-in callback.");
  }

  // Concord Cloud's registered redirect forwards the code to the port carried in state.
  for (const [name, value] of Object.entries({
    response_type: "code",
    client_id: login.clientId,
    redirect_uri: redirectUrl.href,
    code_challenge: NodeCrypto.createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: `${address.port}.${nonce}`,
    scope: "email",
  })) {
    authorizationUrl.searchParams.set(name, value);
  }

  const abort = () => received.reject(deadline.reason);
  deadline.addEventListener("abort", abort, { once: true });
  if (deadline.aborted) abort();
  const tokens = received.promise
    .finally(() => {
      deadline.removeEventListener("abort", abort);
      server.close();
    })
    .then((code) =>
      requestTokens(
        login,
        {
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUrl.href,
          code_verifier: verifier,
        },
        (url, init) => fetch(url, { ...init, redirect: "error" }),
        Date.now,
        deadline,
      ),
    );
  return { authorizationUrl: authorizationUrl.href, tokens };
}
