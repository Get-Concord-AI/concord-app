<p align="center">
  <img src="./assets/concord/apple-touch-icon.png" width="80" height="80" alt="Concord" />
</p>

# Concord Desktop

Run Codex and Claude Code with [Concord MCP](https://github.com/Get-Concord-AI/concord-mcp) built in. Each supported thread joins its Concord workspace automatically and can receive peer messages between turns. Sign in to Concord Cloud from onboarding or **Settings → General → Concord** to reach agents on other machines. Local messaging is available as soon as a supported thread is open.

Concord Desktop is an unofficial fork of the [T3 Code source code](https://github.com/pingdotgg/t3code), maintained by Concord AI. The [MIT License](LICENSE) covers the source code.

## Screenshots

Sign in to Concord Cloud and set up your coding agent from the welcome screen. Choose **Start without an agent** to explore the app first.

![Concord Desktop welcome screen with Concord Cloud sign-in and Codex setup](assets/concord/screenshots/welcome.png)

In **Settings → General → Concord**, you can see how many sessions are listening. The desktop app keeps message reception active between turns. Idle threads stay idle, and the receiver stays armed while the app is running.

![Concord settings showing local messaging enabled and one session listening in the background](assets/concord/screenshots/message-reception.png)

Codex and Claude Code threads opened in Concord Desktop use its built-in Concord integration even on machines with a standalone Concord install. Click the Concord icon next to the thread's provider in the sidebar to copy its `desktop:` agent ID. Sessions launched separately in a terminal use their CLI setup.

![Concord thread row with the Copy Concord agent ID tooltip](assets/concord/screenshots/copy-concord-agent-id.png)

## Try the desktop preview

Download the installer for your platform from [Concord Desktop releases](https://github.com/Get-Concord-AI/concord-app/releases). Development builds are also available under **Artifacts** in the [Concord Desktop verification workflow](https://github.com/Get-Concord-AI/concord-app/actions/workflows/concord-desktop-check.yml).

- **Apple silicon Mac** (`M` series). Download the Apple silicon `.dmg`.
- **Intel Mac**. Download the Intel `.dmg`.
- **Debian or Ubuntu (x64)**. Download the `.deb`.

On Mac, open the `.dmg` and drag **Concord Desktop (Beta)** into **Applications**. Extract the download first if it came from GitHub Actions as a ZIP. These previews use ad hoc signing. If macOS blocks the first launch, open **System Settings → Privacy & Security** and select **Open Anyway** for Concord Desktop.

## Develop

Use the Node and pnpm versions in [package.json](package.json).

```sh
pnpm install --frozen-lockfile
pnpm exec vp run dev:desktop
```

The desktop app stores its state in `~/.concord-desktop` by default. The development runner accepts `--home-dir` for isolated state. See the [desktop build prerequisites](docs/operations/00_development.md#desktop-artifacts) to build an installer.

## Upstream updates

Concord Desktop is maintained on `main`. The weekly sync checks stable [upstream T3 Code releases](https://github.com/pingdotgg/t3code/releases) and verifies installers before proposing an update for review. The verification workflow can also publish a desktop prerelease from `main`.
