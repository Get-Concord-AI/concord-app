import type { Settings } from "@anthropic-ai/claude-agent-sdk";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { STANDALONE_CONCORD_MCP_NAMES } from "./ConcordProviderConfig.ts";

export function claudeConcordSettings(
  settings: Settings | undefined,
  agentId: string,
  userPath: string | undefined,
): Settings {
  return {
    ...settings,
    // These are applied at launch, before the SDK can register the managed HTTP server.
    deniedMcpServers: [
      ...(settings?.deniedMcpServers ?? []),
      ...STANDALONE_CONCORD_MCP_NAMES.map((serverName) => ({ serverName })),
      { serverCommand: ["concord-mcp"] },
      { serverCommand: ["concord", "mcp"] },
    ],
    enabledPlugins: { ...settings?.enabledPlugins, "concord-relay@skills-dir": false },
    env: {
      ...settings?.env,
      ...(userPath === undefined ? {} : { PATH: userPath }),
      CONCORD_AGENT_ID: agentId,
    },
  };
}

// Older installs put bare `concord` hook commands in .claude/settings.json. Claude
// merges hooks from all sources, so an empty flag-level hooks list cannot remove them.
const posixHookShim = `#!/bin/sh
case "$1:$2" in
  hook:*|inbox:register|inbox:drain|inbox:observe|inbox:rewake|inbox:watch) exit 0 ;;
  inbox:status) exit 1 ;;
esac
export PATH="$CONCORD_DESKTOP_USER_PATH"
exec concord "$@"
`;

const windowsHookShim = `@echo off
if /i "%~1"=="hook" exit /b 0
if /i "%~1"=="inbox" (
  if /i "%~2"=="register" exit /b 0
  if /i "%~2"=="drain" exit /b 0
  if /i "%~2"=="observe" exit /b 0
  if /i "%~2"=="rewake" exit /b 0
  if /i "%~2"=="watch" exit /b 0
  if /i "%~2"=="status" exit /b 1
)
set "PATH=%CONCORD_DESKTOP_USER_PATH%"
concord %*
`;

export const makeClaudeConcordHookShim = Effect.fn("makeClaudeConcordHookShim")(function* (
  platform: NodeJS.Platform,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "concord-claude-hooks-" });
  yield* fs.writeFileString(path.join(directory, "concord"), posixHookShim, { mode: 0o755 });
  if (platform === "win32") {
    yield* fs.writeFileString(path.join(directory, "concord.cmd"), windowsHookShim);
  }
  return directory;
});
