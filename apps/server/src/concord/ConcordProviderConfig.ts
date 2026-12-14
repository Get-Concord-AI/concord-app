export const DESKTOP_CONCORD_MCP_SERVER = "concord-desktop";
export const STANDALONE_CONCORD_MCP_NAMES: ReadonlyArray<string> = ["concord", "concord-mcp"];

export function isStandaloneConcordMcpServer(name: string, command?: unknown, args?: unknown) {
  const executable =
    typeof command === "string" ? command.split(/[/\\]/u).at(-1)?.toLowerCase() : undefined;
  return (
    STANDALONE_CONCORD_MCP_NAMES.includes(name) ||
    /^concord-mcp(?:\.(?:exe|cmd))?$/u.test(executable ?? "") ||
    (/^concord(?:\.(?:exe|cmd))?$/u.test(executable ?? "") &&
      Array.isArray(args) &&
      args[0] === "mcp")
  );
}
