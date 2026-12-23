<div align="center">
  <img src="docs/assets/readme-icon.svg" alt="n8n Werk logo" width="76">

  <h1>n8n Werk</h1>

  <p>An open-source agent workspace for work.</p>

  <p>
    <a href="https://github.com/n8n-io/werk/releases/latest/download/n8n-Werk-mac.dmg"><img src="docs/assets/readme-download.svg" alt="Download for Mac" height="40"></a>
    &nbsp;
    <a href="#linux-x86_64"><img src="docs/assets/readme-download-linux.svg" alt="Download for Linux" height="40"></a>
  </p>

  <p>
    <sub>Apple Silicon (macOS 12+) · Linux (x86_64 AppImage) · Apache 2.0 · Research preview from n8n Labs</sub>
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

Ubuntu restricts unprivileged user namespaces, which the Chromium sandbox needs, to apps with an AppArmor profile that allows them. Without one, n8n Werk exits at launch. The installer detects this and offers to add a profile for n8n Werk only (with `sudo`), so the protection stays on for everything else. The profile follows the install path, so it keeps working across updates.

If you run the AppImage directly, add the profile yourself. Set `APP` to the AppImage's absolute path:

```sh
APP="$HOME/Applications/n8n-Werk-linux-x86_64.AppImage"
sudo tee /etc/apparmor.d/n8n-werk >/dev/null <<EOF
abi <abi/4.0>,
include <tunables/global>

profile n8n-werk "$APP" flags=(unconfined) {
  userns,
  include if exists <local/n8n-werk>
}
EOF
sudo apparmor_parser -r /etc/apparmor.d/n8n-werk
```

The AppImage path is writable by your user, so this is weaker than Ubuntu's profiles for apps installed by root. To remove it, run `sudo apparmor_parser -R /etc/apparmor.d/n8n-werk && sudo rm /etc/apparmor.d/n8n-werk`.

## Getting started

It's very easy to get started with n8n Werk:

1. [Install n8n Werk](#install) for macOS or Linux
2. Connect a model provider
3. Import from existing ADEs
4. You're good to go!

## Good to know

- **Bring your own provider** _(ChatGPT and Claude subscriptions are available)_
- **No hosted or team version** yet.
- **Usage data.** n8n Werk collects usage data to help us improve it. It never includes personal data, prompts, code, file paths or secrets. Turn it off in **Settings → Editor → Privacy**.

## Reviews

<img width="2320" height="3205" alt="n8n-werk-reviews" src="docs/assets/readme-reviews.png" />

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
