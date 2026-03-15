# agent-product-team

A GitHub issue poller that dispatches AI coding agents in terminal windows. Each open issue is routed to a specialised agent (orchestrator, security advisor, implementer, or reviewer) based on its labels. Supports **Claude CLI** and **GitHub Copilot CLI** as agent backends.

## Install

```bash
npm install https://github.com/guenoledc/agent-product-team
```

## Quick Start

```bash
# 1. Run setup (checks dependencies, detects terminal, creates GitHub labels, writes .apteam)
npx apteam-setup

# 2. Edit .apteam to fill in any remaining required variables

# 3. Start the poller
npx apteam
```

## How It Works

Every `POLL_INTERVAL_MS` milliseconds the poller:

1. Checks agent CLI subscription usage — skips spawning new agents if over threshold (Claude backend only).
2. Cleans up finished or timed-out agents.
3. Closes orchestrated epics whose sub-tasks are all done.
4. Auto-unblocks issues whose GitHub blocking relationships are resolved.
5. Monitors epics awaiting plan review — re-triggers the orchestrator when a new comment appears.
6. Fetches open GitHub issues that are not `agent-running`, `blocked`, or `question`.
7. Routes each issue to an agent role by labels.
8. Creates a git worktree on branch `issue-{N}`, writes `TASK.md` and `run.sh`, opens the configured terminal.

## Label → Agent Routing

| Labels on issue | Agent invoked |
|---|---|
| `epic` | Orchestrator |
| `task` (no `security-reviewed`) | Security Advisor |
| `task` + `security-reviewed` | Implementer |
| `quick` | Implementer (skips orchestration and security review) |
| `in-review` | Reviewer |

### Label flows

**Full flow** (new features, use `task` label):
```
[task] → Security Advisor → [security-reviewed] → Implementer → [in-review] → Reviewer → closed
```

**Quick flow** (bug fixes, refactors, use `quick` label):
```
[quick] → Implementer → [in-review] → Reviewer → closed
```

**Epic flow** (large features, use `epic` label):
```
[epic] → Orchestrator → creates [task] sub-issues → (full flow per sub-issue)
```

### Control labels

| Label | Meaning |
|---|---|
| `agent-running` | An agent is currently working on this issue |
| `blocked` | Waiting on another issue — auto-removed when all blockers close |
| `question` | Agent needs user input — reply on GitHub; poller re-triggers automatically |

## Project Context

The poller reads `CLAUDE.md` from the project root (if present) and prepends it to every agent's task prompt. Use `CLAUDE.md` to describe your project's architecture, conventions, and domain rules — agents will follow them without needing customised agent files.

### Supplementary Agent Prompts

If you need to add workflow instructions beyond `CLAUDE.md`, set `AGENTS_DIR` in `.apteam` to a folder containing per-role `.md` files. These are **appended** after the built-in prompts — they do not replace them.

```
your-project/
└── agents/
    └── security.md   # extra security rules appended after built-in security prompt
```

```
AGENTS_DIR=./agents
```

## Configuration

Copy `.apteam.example` to `.apteam` and fill in values. Add `.apteam` to your `.gitignore`.

### Required variables

| Variable | Description |
|---|---|
| `AGENT_CLI` | Agent backend: `claude` or `copilot` |
| `POLL_INTERVAL_MS` | Polling interval in milliseconds |
| `MAX_CONCURRENT_AGENTS` | Maximum agent windows open at once |
| `WORKTREE_BASE_DIR` | Directory for git worktrees (absolute or relative to project root) |
| `COOLDOWN_HOURS` | Hours to pause after a rate limit is hit |
| `DEFAULT_MODEL` | Model used by all agents (e.g. `claude-sonnet-4-6` for Claude, `gpt-4.1` for Copilot) |

### Optional variables

| Variable | Default | Description |
|---|---|---|
| `GH_REPO` | auto-detected | GitHub repo (`owner/repo`); auto-detected from `.git/config` if unset |
| `TERMINAL` | auto-detect | Terminal backend: `iterm2`, `terminal.app`, `tmux`, `windows-terminal`, `headless` |
| `AGENTS_DIR` | _(unset)_ | Path to supplementary per-role `.md` files |
| `AGENT_TIMEOUT_HOURS` | `8` | Hours before an unresponsive agent is timed out |
| `MAX_USAGE_PERCENT` | `80` | Usage threshold above which no new agents are spawned (Claude backend only) |
| `USAGE_CHECK_INTERVAL_MS` | `1800000` | How often to refresh the subscription usage cache (Claude backend only) |
| `MODEL_REVIEWER` | `DEFAULT_MODEL` | Model override for the reviewer role |
| `MODEL_ORCHESTRATOR` | `DEFAULT_MODEL` | Model override for the orchestrator role |
| `MODEL_SECURITY` | `DEFAULT_MODEL` | Model override for the security advisor role |
| `MODEL_IMPLEMENTER` | `DEFAULT_MODEL` | Model override for the implementer role |
| `GH_REPO_TOKEN` | _(unset)_ | GitHub PAT for a separate account used for repo operations (see [Dual-Profile Setup](#dual-profile-setup)) |

## Dual-Profile Setup

If your agent CLI (Copilot or Claude) is authenticated with a **GitHub Enterprise Managed User (EMU)** account that cannot access repos outside its enterprise, you can use a separate personal GitHub account for all repo operations (issues, PRs, labels, GraphQL).

1. Create a [fine-grained Personal Access Token](https://github.com/settings/personal-access-tokens) on your personal GitHub account.
2. Scope it to the target repository with these permissions:
   - **Issues**: Read & Write
   - **Pull requests**: Read & Write
   - **Contents**: Read & Write
3. Set `GH_REPO_TOKEN` in your `.apteam` file (or run `apteam-setup` and answer yes to the dual-profile prompt):
   ```
   GH_REPO_TOKEN=github_pat_xxxxxxxxxxxxxxxxxxxx
   ```

When `GH_REPO_TOKEN` is set:
- All `gh` CLI commands in the **poller** use this token (via `GH_TOKEN` env injection).
- All `gh` CLI commands in **agent scripts** (Copilot/Claude) use this token.
- The **agent CLI itself** (Copilot or Claude) continues using its own authentication (EMU OAuth), unaffected.

When `GH_REPO_TOKEN` is **not** set, everything works as before — `gh` uses its default authenticated session.

## Requirements

- Node.js >= 18
- [`gh` CLI](https://cli.github.com/) installed and authenticated
- One of the following agent CLIs:
  - [`claude` CLI](https://claude.ai/claude-code) installed and authenticated — set `AGENT_CLI=claude`
  - [`copilot` CLI](https://gh.io/copilot-cli) installed and authenticated — set `AGENT_CLI=copilot`

## Runtime Files

The poller writes these files to the project root (cwd):

| File | Purpose |
|---|---|
| `poller.pid` | Process lock — prevents duplicate instances |
| `poller-state.json` | Persisted agent tracking and rate limit state |
| `usage-cache.json` | Cached subscription usage data |

All three should be added to `.gitignore`.

## File Structure

```
agent-product-team/
├── bin/
│   ├── cli.js              # `apteam` entry point
│   └── setup.js            # `apteam-setup` entry point
├── lib/
│   ├── backends/
│   │   ├── index.js          # Backend factory (returns claude or copilot)
│   │   ├── claude.js         # Claude CLI backend
│   │   └── copilot.js        # Copilot CLI backend
│   ├── detect-repo.js      # Auto-detect GH_REPO from .git/config
│   ├── gh.js               # Centralized gh CLI wrapper with token injection
│   └── setup-labels.js     # Create required GitHub labels
├── agents/                 # Built-in generic agent prompts
│   ├── orchestrator.md
│   ├── security.md
│   ├── implementer.md
│   └── reviewer.md
├── index.js                # Polling loop
├── router.js               # Label routing and prompt composition
├── worktree.js             # Git worktree management
├── terminal.js             # Terminal window launcher
├── state.js                # Runtime state persistence
└── usage.js                # Subscription usage tracking (Claude backend)
```
