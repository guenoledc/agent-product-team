# claude-agent-poller

A GitHub issue poller that dispatches AI coding agents in terminal windows. Each open issue is routed to a specialised agent (orchestrator, security advisor, implementer, or reviewer) based on its labels. Supports **Claude CLI** and **GitHub Copilot CLI** as agent backends.

## Install

```bash
npm install https://github.com/your-org/claude-agent-poller
```

## Quick Start

```bash
# 1. Run setup (checks dependencies, detects terminal, creates GitHub labels, writes .agent-poller)
npx claude-agent-poller-setup

# 2. Edit .agent-poller to fill in any remaining required variables

# 3. Start the poller
npx claude-agent-poller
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
| `in-review` | Reviewer |

### Control labels

| Label | Meaning |
|---|---|
| `agent-running` | An agent is currently working on this issue |
| `blocked` | Waiting on another issue — auto-removed when all blockers close |
| `question` | Agent needs user input — reply on GitHub; poller re-triggers automatically |

## Project Context

The poller reads `CLAUDE.md` from the project root (if present) and prepends it to every agent's task prompt. Use `CLAUDE.md` to describe your project's architecture, conventions, and domain rules — agents will follow them without needing customised agent files.

### Supplementary Agent Prompts

If you need to add workflow instructions beyond `CLAUDE.md`, set `AGENTS_DIR` in `.agent-poller` to a folder containing per-role `.md` files. These are **appended** after the built-in prompts — they do not replace them.

```
your-project/
└── agents/
    └── security.md   # extra security rules appended after built-in security prompt
```

```
AGENTS_DIR=./agents
```

## Configuration

Copy `.agent-poller.example` to `.agent-poller` and fill in values. Add `.agent-poller` to your `.gitignore`.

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
claude-agent-poller/
├── bin/
│   ├── cli.js              # `claude-agent-poller` entry point
│   └── setup.js            # `claude-agent-poller-setup` entry point
├── lib/
│   ├── backends/
│   │   ├── index.js          # Backend factory (returns claude or copilot)
│   │   ├── claude.js         # Claude CLI backend
│   │   └── copilot.js        # Copilot CLI backend
│   ├── detect-repo.js      # Auto-detect GH_REPO from .git/config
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
