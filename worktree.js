'use strict';

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// The project root is the directory from which the poller is run.
const REPO_ROOT = process.cwd();

function resolveBase() {
  const base = process.env.WORKTREE_BASE_DIR;
  return path.isAbsolute(base) ? base : path.resolve(REPO_ROOT, base);
}

// Creates a git worktree for the given issue number on branch issue-{N}.
// Returns the absolute path to the worktree.
function create(issueNumber) {
  const base = resolveBase();
  const worktreePath = path.join(base, `issue-${issueNumber}`);
  const branch = `issue-${issueNumber}`;

  fs.mkdirSync(base, { recursive: true });

  if (fs.existsSync(worktreePath)) {
    console.log(`[worktree] Reusing existing worktree for issue #${issueNumber}`);
    return worktreePath;
  }

  const branchExists = (() => {
    try {
      execSync(`git -C "${REPO_ROOT}" show-ref --verify refs/heads/${branch}`, { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  })();

  if (branchExists) {
    execSync(`git -C "${REPO_ROOT}" worktree add "${worktreePath}" ${branch}`, { stdio: 'inherit' });
  } else {
    execSync(`git -C "${REPO_ROOT}" worktree add -b ${branch} "${worktreePath}" main`, { stdio: 'inherit' });
  }

  return worktreePath;
}

// Removes the worktree for the given issue number.
function remove(issueNumber) {
  const worktreePath = path.join(resolveBase(), `issue-${issueNumber}`);
  try {
    execSync(`git -C "${REPO_ROOT}" worktree remove --force "${worktreePath}"`, { stdio: 'ignore' });
    console.log(`[worktree] Removed worktree for issue #${issueNumber}`);
  } catch (err) {
    console.warn(`[worktree] Could not remove worktree for issue #${issueNumber}: ${err.message}`);
  }
}

// Writes TASK.md (agent prompt) and run.sh (launcher script) into the worktree.
function writeFiles(worktreePath, { prompt, role, issueNumber }) {
  fs.writeFileSync(path.join(worktreePath, 'TASK.md'), prompt);

  // run.sh is executed inside the terminal window.
  // It loads the .agent-poller config, then invokes claude with the task prompt via stdin.
  const repoRootAbs = path.resolve(REPO_ROOT);
  const runScript = [
    '#!/bin/bash',
    '# Do not use -e: we need to reach the status-file write even when claude exits non-zero.',
    'set -uo pipefail',
    '',
    '# Load .agent-poller config from project root',
    `[ -f "${repoRootAbs}/.agent-poller" ] && set -a && source "${repoRootAbs}/.agent-poller" && set +a`,
    '',
    '# Unset CLAUDECODE so the claude CLI does not refuse to start inside a parent session.',
    'unset CLAUDECODE',
    '',
    `echo "[Agent: ${role} / issue #${issueNumber}] Started at $(date)"`,
    `cd "${worktreePath}"`,
    '',
    '# Resolve model: role-specific override takes precedence over DEFAULT_MODEL.',
    `MODEL="\${MODEL_${role.toUpperCase()}:-\$DEFAULT_MODEL}"`,
    '# Run claude, tee output to terminal AND a log file for rate-limit detection.',
    "claude -p --model \"$MODEL\" --allowedTools 'Bash(git:*),Bash(gh:*),Read,Write,Edit,Glob,Grep' < TASK.md 2>&1 | tee .agent-output",
    '# PIPESTATUS[0] is claude exit code; PIPESTATUS[1] is tee (always 0).',
    'CLAUDE_EXIT=${PIPESTATUS[0]}',
    '',
    '# Detect rate limit by scanning output for known Claude CLI messages.',
    'if grep -qiE "rate.?limit|usage.?limit|too many requests|over.?capacity|claude\\.ai/upgrade|quota exceeded|exceeded your usage" .agent-output; then',
    '  echo "rate-limited" > .agent-status',
    `  echo "[Agent: ${role} / issue #${issueNumber}] Rate limited at $(date)"`,
    'elif [ "$CLAUDE_EXIT" -eq 0 ]; then',
    '  echo "completed" > .agent-status',
    `  echo "[Agent: ${role} / issue #${issueNumber}] Completed at $(date)"`,
    '  # Window closes automatically because the session was started with "exec bash run.sh".',
    'else',
    '  echo "error:$CLAUDE_EXIT" > .agent-status',
    `  echo "[Agent: ${role} / issue #${issueNumber}] Exited with error $CLAUDE_EXIT at $(date)"`,
    '  # Leave window open on error so output can be inspected.',
    'fi'
  ].join('\n');

  const runPath = path.join(worktreePath, 'run.sh');
  fs.writeFileSync(runPath, runScript);
  fs.chmodSync(runPath, 0o755);
}

module.exports = { create, remove, writeFiles };
