![Weacon — One repo. Two agents. Your call.](docs/weacon.svg)

<p align="center">
  <a href="https://github.com/WutingjiaX/weacon/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/WutingjiaX/weacon/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
</p>

<p align="center">
  <a href="README.md">简体中文</a> · <a href="#quick-start">Quick start</a> · <a href="#try-the-demo">Demo</a> · <a href="#documentation">Docs</a>
</p>

# Give two agents the same bug. Pick the better patch.

**Weacon is a self-hosted workspace for coding agents.** Connect your laptops and servers to one browser tab. Run agents in parallel on separate Git worktrees, inspect the diffs and run the tests yourself.

> A customer picked free shipping. Checkout still charged ¥9.90.

Start two tasks from the same `main`. Ask **Codex** for a one-line fix. Ask **Claude Code** to make the difference between free shipping and a missing quote explicit. Both can edit the same file at once, even while you have uncommitted work in your own checkout.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/workspace-dark.png">
  <img width="100%" src="docs/workspace-light.png" alt="Two Weacon tasks on the same Mac mini. Codex shows a one-line fix and the results of four tests while Claude Code works in a second worktree.">
</picture>

*Actual Weacon interface with sample machines, tasks and conversations. The walkthrough below reproduces the test results without a model.*

The culprit is `amount || 990`. Both `0` and `undefined` trigger the fallback. Would you reach for `??` or spell out the rule with an `if`? [Try both against the same four tests](#try-the-demo).

## Close the tab. Keep the job running.

- **Pick up on another device.** Agents run on the connected machine. As long as the machine and processes stay up, you can reopen a conversation or reattach to its `tmux` shell.
- **Change the frontend and API together.** Add multiple repositories to a task and choose a base branch and target path for each. Install dependencies with [setup hooks](docs/guidance/task-setup-trigger-hooks.md) and run dev servers as [managed scripts](docs/guidance/task-managed-scripts.md).
- **Schedule recurring work.** Have an agent review last night's commits every morning in an existing task. Read the notification in Weacon or connect a messaging bot.
- **Bring your own tools.** Choose Claude Code, Codex, TraeX, Pi, DeepSeek Harness or Antigravity, subject to OS and provider support. Install and sign in to the tools on the execution machine. Models and credentials are separate.

## Quick start

Run the platform and execution service on the **same machine** first. A local account is enough to try repositories, tasks and the browser terminal. You can connect a model, identity provider or bot later. The UI labels below are in Chinese so you can match them on screen.

### 1. Start the platform

Install Git and Docker with Compose v2 on Linux, macOS or Docker-enabled WSL2. The initial build needs access to public container images and npm.

```sh
git clone https://github.com/WutingjiaX/weacon.git
cd weacon
./scripts/quickstart.sh you@example.com
```

Replace `you@example.com` with your login email. No mail server or email verification is required. The script starts Weacon and MySQL 8. **Save the administrator password when it appears. It's only shown once.** Open [your local Weacon instance](http://127.0.0.1:4600/weacon) and sign in.

### 2. Connect the machine

Use Node.js 24.x (24.11 or newer), Git and `tmux`. Run these commands from the same `weacon` directory. Skip the first line if you have pnpm 11.13.1.

```sh
npm install --global pnpm@11.13.1
pnpm install --frozen-lockfile
pnpm run build:agent
pnpm run cli setup
```

Go to **开发机 → 新增机器** (add a machine) and select **出站开发机** (outbound). Run the following command.

```sh
pnpm run cli start -b http://127.0.0.1:4600/weacon --ws --prompt-auth
```

When prompted, copy the device key from step 3 of the dialog and paste it into your terminal. The machine opens an outbound connection, so you can leave inbound ports closed. Wait until it appears online.

### 3. Start a task

1. Select the machine under **开发机**, click **Add repo → 关联已有仓库** and enter the absolute path of a Git repository with at least one commit. You can also choose **Clone 新仓库** or [create the demo repository](#try-the-demo).
2. Go to **任务空间 → 新增任务**. Give the task a name, select a repository and choose a base branch. Leave **Feature ID** blank for a generated branch name.
3. Once the task is ready, open **Shell**, enter the repository subdirectory and run `git status -sb`. If a coding tool is installed and authenticated, select **新建对话** to start a conversation.

<details>
<summary><b>Remote machines, custom ports and native dependencies</b></summary>

- `127.0.0.1` always points to the current machine. For remote access, configure HTTPS, WebSocket forwarding and `WEACON_PUBLIC_URL` using the [deployment guide](platform/README.md). Use the same source revision on the execution machine and replace the URL after `-b`.
- To change the port on first install, use `WEACON_PORT=4700 ./scripts/quickstart.sh you@example.com` and update both URLs accordingly. Rerunning the script preserves existing accounts and `.env`.
- The browser shell needs `tmux` and a supported connection mode. The local device option **本地设备** disables the browser shell. Install `ripgrep` for file search. If no prebuilt native PTY module is available, install Python 3, make and a C++ compiler.

</details>

## Try the demo

You only need Git and Node.js. This snippet creates an isolated `checkout` repository under your home directory, prints its absolute path and runs four tests. **Expect one failure on the first run.** The free order costs 990 cents to ship.

<details>
<summary><b>Show the copyable script to reproduce the bug</b></summary>

```sh
(
  set -eu
  demo=$(mktemp -d "$HOME/weacon-demo.XXXXXX")
  mkdir "$demo/checkout"
  cd "$demo/checkout"
  git init -q -b main

  cat > shipping.mjs <<'JS'
export function shippingCents(amount) {
  return amount || 990;
}
JS

  cat > shipping.test.mjs <<'JS'
import test from 'node:test'
import assert from 'node:assert/strict'
import { shippingCents } from './shipping.mjs'

for (const [amount, expected] of [[0, 0], [500, 500], [null, 990], [undefined, 990]]) {
  test(`shippingCents(${amount})`, () => {
    assert.equal(shippingCents(amount), expected)
  })
}
JS

  git add shipping.mjs shipping.test.mjs
  git -c user.name=Demo -c user.email=demo@example.test commit -qm 'Reproduce shipping bug'
  pwd -P
  node --test
)
```

</details>

Link the printed path in Weacon. Keep the name `checkout`. Create two tasks from `main` with the default target path. Send each agent its own prompt.

| Task | Feature ID | Prompt |
| --- | --- | --- |
| Minimal patch | `fix/free-shipping` | **Codex**, reproduce the ¥9.90 charge for free shipping in `checkout`. Change one line, run the tests and leave the diff uncommitted. |
| Explicit fallback | `fix/explicit-fallback` | **Claude Code**, in `checkout` use an explicit condition to distinguish a zero fee from a missing quote. Keep the tests intact, run them and leave the diff uncommitted. |

Open **Shell** in each task and check the branch name, patch and test results.

```sh
cd checkout
git status -sb
git diff
node --test
```

**Prefer to try it by hand?** Edit `shipping.mjs` as shown and run `node --test` in the repository.

```diff
-  return amount || 990;
+  return amount ?? 990;
```

Free shipping should cost **0**. A fee of **500** should stay at **500**. Only `null` and `undefined` should fall back to **990**. Once both patches pass all four tests, choose the one you'd rather maintain.

## Documentation

The detailed guides below are in Chinese.

| Goal | Guide |
| --- | --- |
| Self-host, reuse MySQL, add accounts or back up | [Platform](platform/README.md) · [Security](SECURITY.md) |
| Manage machines, tools and notifications | [CLI](weacon-cli/README.md) · [Agent](weacon-agent/README.md) · [Providers](docs/guidance/task-provider-config.md) |
| Connect OIDC, Feishu, Lark, Orca, Meego or webhooks | [Optional integrations](docs/integrations.md) |
| Use the macOS client or a read-only dashboard | [Weacon for Mac](weacon-mac/README.md) · [Dashboard](dashboard/README.md) |
| Extend the protocol or run unit, database and end-to-end tests | [Actions](ACTION.md) · [Contributing](CONTRIBUTING.md) |

<details>
<summary><b>Stop, restart and upgrade</b></summary>

Run each command from the Weacon repository root on the relevant machine.

```sh
pnpm run cli stop               # Stop the execution service
docker compose stop             # Stop the platform and database, keeping the volume
docker compose up -d --wait     # Restart the platform and database
```

Before upgrading, back up the database, `.env` and the machine's `~/.weacon` directory. Check out the desired revision and run `docker compose up --build -d --wait`. The platform applies migrations on startup. Stop the execution service, sync the same source revision, reinstall dependencies, rebuild and reconnect. Removing the database volume destroys its data. Use an empty database and fresh keys for new installations.

</details>

### Permissions and data

Worktrees keep file changes separate. The terminal, scripts and coding agents still have the OS permissions of the account running them. Use a dedicated low-privilege account. Working directories live on the execution machine. Conversations and file contents may pass through the platform or be sent to the selected model provider. Review the [security guide](SECURITY.md) before connecting real repositories.

[Apache License 2.0](LICENSE) · Third-party tools and services have their own terms.
