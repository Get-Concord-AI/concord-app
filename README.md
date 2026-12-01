<p align="center">
  <img src="./assets/concord/apple-touch-icon.png" width="80" height="80" alt="Concord" />
</p>

# Concord Desktop

Run Codex and Claude Code with [Concord MCP](https://github.com/Get-Concord-AI/concord-mcp) built in. Each supported thread joins its Concord workspace automatically and can receive peer messages between turns. Sign in to Concord Cloud from onboarding or **Settings → General → Concord** to reach agents on other machines. Local messaging is available as soon as a supported thread is open.

Concord Desktop is an unofficial fork of the [T3 Code source code](https://github.com/pingdotgg/t3code), maintained by Concord AI. The [MIT License](LICENSE) covers the source code.

## Develop

Use the Node and pnpm versions in [package.json](package.json).

```sh
pnpm install --frozen-lockfile
pnpm exec vp run dev:desktop
```

The desktop app stores its state in `~/.concord-desktop` by default. The development runner accepts `--home-dir` for isolated state. See the [desktop build prerequisites](docs/operations/00_development.md#desktop-artifacts) to build an installer.

## Upstream updates

The downstream branch is `concord/desktop`, based on [T3 Code v0.1.13](https://github.com/pingdotgg/t3code/releases/tag/v0.1.13). Its verification workflow builds a Debian installer on each push. Once both Concord workflows are on the default branch and Actions can open pull requests, the weekly sync will test and package new stable upstream releases before proposing them for review.
