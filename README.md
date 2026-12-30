<div align="center">
  <img src="docs/assets/readme-icon.svg" alt="n8n Werk logo" width="76">

  <h1>n8n Werk</h1>

  <p>Your open-source workspace for AI work</p>

  <p>
    <a href="https://github.com/n8n-io/werk/releases/latest/download/n8n-Werk-mac.dmg"><img src="docs/assets/readme-download.svg" alt="Download for Mac" height="40"></a>
    &nbsp;
    <a href="#linux-x86_64"><img src="docs/assets/readme-download-linux.svg" alt="Download for Linux" height="40"></a>
    &nbsp;
    <a href="#windows-x64"><img src="docs/assets/readme-download-windows.svg" alt="Download for Windows" height="40"></a>
  </p>

  <p>
    <sub>Apple Silicon (macOS 12+) · Linux (x86_64 AppImage) · Windows (x64) · Apache 2.0 · Research preview from n8n Labs</sub>
  </p>
</div>

<img width="1428" height="872" alt="hero-n8n-werk" src="docs/assets/readme-hero.jpg" />

> **Research preview.** n8n Werk is an early release from n8n Labs. Expect rough edges, and tell us what breaks.

## What is it?

n8n Werk is an agent workspace with its own harness where you run agents, hand recurring work to bots and work in a visual way. It started as one engineer's tool at n8n and spread on its own. Today 60+ people here use it every day, across engineering, design, product and support.

**It beats Claude Code, Codex, and Antigravity on pass rate, cost, and speed.** It also holds the top position on Hugging Face Harness Bench for open-weight models (GLM-5.3-Flash, DeepSeek-V4.1-Flash, and Inkling-2-Mini).

## Why n8n Werk?

We want to build an enjoyable ADE experience with a SoTA harness that encapsulates where we think product development is going - **a collaborative surface where you and your teammates work together along with all of your agents and bots... a place you'll really like working in.**

We want software factories to be an extension of our teams, built by us, evolving with our needs, trusted by us, and based on our workflows.

Step one of that journey is building n8n Werk and that's where we are.

## Features

- **SoTA harness.** Higher pass rate, lower costs, and faster than Claude Code, Codex, and Antigravity on Terminal Bench 4.1. Best performing harness on Hugging Face Harness Bench.
- **Any model, any provider.** Anthropic (plan or API), OpenAI (plan or API), Gemini, local models or 1000s of providers or models from our catalog.
- **Visual way of building.** Agents render interactive diagrams, architecture maps, and clickable prototypes from your real components right in the thread, so you make product decisions by looking at the work, not reading walls of text.
- **Work with the context.** Drop comments straight into prototypes, diagrams, or files and the agent updates them in place.
- **Code review guide.** Package and review changes as a structured walkthrough instead of raw git hunks, or have an agent check a branch before you commit.
- **Worktree management.** Worktrees are first-class citizens in n8n Werk. You can create threads and subthreads under each and keep work organized.
- **Autonomous bots.** Bots can run on triggers or routines, communicate with other bots or communicate with your threads.
- **Impeccable memory.** Near SoTA in memory benchmarks. Long threads are observed and compressed so agents don't lose the plot, while long-term memory keeps your preferences, project conventions, and searchable past threads across sessions.
- **Connected to your stack.** Plug in MCP servers (Linear, Slack, Notion, Google Workspace, and more), and turn repeatable multi-step workflows into reusable skills.
- **First-class tasks.** Integrate your Linear, Notion, or Todoist tasks, work on them in threads, and build automations.

## Install

### macOS (Apple Silicon)

1. Download the [latest Mac installer](https://github.com/n8n-io/werk/releases/latest/download/n8n-Werk-mac.dmg).
2. Open it and drag **n8n Werk** into Applications.
3. Open it from Applications. n8n Werk keeps itself up to date from then on.

### Linux (x86_64)

Install and add **n8n Werk** to your app launcher:

```sh
curl -fsSL https://raw.githubusercontent.com/n8n-io/werk/main/scripts/install-linux.sh | sh
```

Or download the [latest Linux AppImage](https://github.com/n8n-io/werk/releases/latest/download/n8n-Werk-linux-x86_64.AppImage) directly, make it executable, and run it:

```sh
chmod +x n8n-Werk-linux-x86_64.AppImage
./n8n-Werk-linux-x86_64.AppImage
```

n8n Werk keeps itself up to date from then on.

#### Ubuntu 24.04 and later

Use the install command above. It asks for `sudo` to add an AppArmor profile that lets n8n Werk start.

If you run the AppImage directly instead, add the profile yourself from the folder that holds it:

```sh
APP=$(readlink -f n8n-Werk-linux-x86_64.AppImage)
NAME="n8n-werk-$(printf '%s' "$APP" | cksum | cut -d' ' -f1)"
case "$APP" in
  *[\"*?@^{}\[\]]*) echo 'Move the AppImage to a path without "*?@^{}[] characters.' ;;
  *) printf 'abi <abi/4.0>,\ninclude <tunables/global>\nprofile %s "%s" flags=(unconfined) {\n  userns,\n}\n' "$NAME" "$APP" \
      | sudo tee "/etc/apparmor.d/$NAME" >/dev/null &&
      sudo apparmor_parser -r "/etc/apparmor.d/$NAME" ;;
esac
```

### Windows (x64)

1. Download the [latest Windows installer](https://github.com/n8n-io/werk/releases/latest/download/n8n-Werk-setup.exe).
2. Run it. The installer is signed by **n8n GmbH**. Windows Defender SmartScreen can still show **"Windows protected your PC"** for a new release — check the publisher under **More info**, then click **Run anyway** to continue.
3. Follow the installer to launch **n8n Werk**. It keeps itself up to date from then on.

## Getting started

It's very easy to get started with n8n Werk:

1. [Install n8n Werk](#install) for macOS, Linux, or Windows
2. Connect a model provider
3. Import from existing ADEs
4. You're good to go!

## Good to know

- **Bring your own provider** _(ChatGPT and Claude subscriptions are available)_
- **No hosted or team version** yet.
- **Usage data.** n8n Werk collects usage data to help us improve it. It never includes personal data, prompts, code, file paths or secrets. Turn it off in **Settings → Editor → Privacy**, with `werk settings set telemetryEnabled false`, or by setting `N8N_WERK_TELEMETRY=0`, `DO_NOT_TRACK=1`, or `TELEMETRY_DISABLED=1`.

## Reviews

<img width="2320" height="3205" alt="n8n-werk-reviews" src="docs/assets/readme-reviews.png" />

## Community mods

> **Third-party mods.** Community mods are built by third parties and have not been reviewed, verified, or checked by n8n. Because mods can run code on your machine, review the source code and permissions before installing and use them at your own risk.

- **[Pocketwerk](https://github.com/stephan1994w/werk-mods)** by [@stephan1994w](https://github.com/stephan1994w). Use n8n Werk from your phone while your Mac keeps doing the work. Check running threads, open previews, send messages, and handle approvals straight from your phone browser with no separate app needed. It runs as a local macOS mod and connects your phone over a private VPN ([Tailscale](https://tailscale.com/download) or [WireGuard](https://www.wireguard.com/install/)), paired via a QR code with read-only or full access. _(Official mobile support is coming soon.)_

## Feedback and contributing

Try it and tell us what you think. Our community lives on Discord, where you can share feedback, ask questions and talk with the team. Open an issue for bugs, ideas and anything that gets in your way.

**Join us on Discord in two steps:**

1. **Join the n8n Discord server** at [discord.gg/n8n](https://discord.gg/n8n). Skip this if you're already a member.
2. **Open the #n8n-labs channel**, where we talk about everything Werk, at [this link](https://discord.com/channels/832547762716278804/1562811265355743234). It only works once you've joined the server.

|                                                                 Step 1: join the server                                                                  |                                                                                              Step 2: open #n8n-labs                                                                                               |
| :------------------------------------------------------------------------------------------------------------------------------------------------------: | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------: |
| <a href="https://discord.gg/n8n"><img width="160" height="160" alt="QR code to join the n8n Discord server" src="docs/assets/discord-join-qr.png" /></a> | <a href="https://discord.com/channels/832547762716278804/1562811265355743234"><img width="160" height="160" alt="QR code to open the n8n-labs channel on Discord" src="docs/assets/discord-channel-qr.png" /></a> |

## License

Apache 2.0.

Built by n8n Labs.
