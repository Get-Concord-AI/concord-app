// @effect-diagnostics globalFetch:off -- Exercises the real local callback with a stub OAuth token endpoint.
import { afterEach, expect, it, vi } from "vite-plus/test";

import { startBrowserLogin } from "./ConcordBrowserLogin.ts";

const configuration = {
  authorizationEndpoint: "https://auth.example.test/authorize",
  tokenEndpoint: "https://auth.example.test/token",
  redirectUri: "https://cloud.example.test/cli/callback",
  clientId: "concord-test",
};

afterEach(() => vi.unstubAllGlobals());

it("requires the browser state and exchanges its code with the PKCE verifier", async () => {
  const browserFetch = fetch;
  const exchange = vi.fn((_url: string, _init: RequestInit) =>
    Promise.resolve(
      Response.json({ access_token: "access", refresh_token: "refresh", expires_in: 3600 }),
    ),
  );
  vi.stubGlobal("fetch", exchange);
  const controller = new AbortController();
  try {
    const login = await startBrowserLogin(configuration, controller.signal);
    const authorize = new URL(login.authorizationUrl);
    const state = authorize.searchParams.get("state") ?? "";
    const port = state.split(".", 1)[0];
    const callback = new URL(`http://127.0.0.1:${port}/callback`);
    callback.searchParams.set("code", "browser-code");
    callback.searchParams.set("state", "other-login");
    expect((await browserFetch(callback)).status).toBe(400);
    expect(exchange).not.toHaveBeenCalled();

    callback.searchParams.set("state", state);
    expect((await browserFetch(callback)).status).toBe(200);
    await expect(login.tokens).resolves.toMatchObject({
      accessToken: "access",
      refreshToken: "refresh",
    });
    const [url, request] = exchange.mock.calls[0] ?? [];
    expect(url).toBe(configuration.tokenEndpoint);
    const body = new URLSearchParams(String(request?.body));
    expect(body.get("code")).toBe("browser-code");
    expect(body.get("redirect_uri")).toBe(configuration.redirectUri);
    expect(body.get("code_verifier")).toMatch(/^[\w-]{43}$/);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
  } finally {
    controller.abort();
  }
});

it("aborts sign-in without exchanging a code", async () => {
  const exchange = vi.fn();
  vi.stubGlobal("fetch", exchange);
  const controller = new AbortController();
  const login = await startBrowserLogin(configuration, controller.signal);
  controller.abort();
  await expect(login.tokens).rejects.toMatchObject({ name: "AbortError" });
  expect(exchange).not.toHaveBeenCalled();
});
