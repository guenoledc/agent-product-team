'use strict';

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { getBackend } = require('./lib/backends');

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

  // Fetch both origin/main and origin/issue-{N} (if it exists) so we have
  // the latest upstream state before creating or attaching the worktree.
  try {
    execSync(`git -C "${REPO_ROOT}" fetch origin main ${branch} 2>/dev/null || git -C "${REPO_ROOT}" fetch origin main`, { stdio: 'inherit' });
  } catch (err) {
    console.warn(`[worktree] Could not fetch from origin: ${err.message}. Proceeding with local state.`);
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
    // Fast-forward the existing local branch to its remote counterpart if one exists,
    // so the agent resumes from the latest pushed state of the issue branch.
    try {
      execSync(`git -C "${REPO_ROOT}" show-ref --verify refs/remotes/origin/${branch}`, { stdio: 'ignore' });
      execSync(`git -C "${REPO_ROOT}" branch -f ${branch} origin/${branch}`, { stdio: 'inherit' });
      console.log(`[worktree] Fast-forwarded ${branch} to origin/${branch}`);
    } catch {
      // No remote branch for this issue — local branch is the source of truth.
    }
    execSync(`git -C "${REPO_ROOT}" worktree add "${worktreePath}" ${branch}`, { stdio: 'inherit' });
  } else {
    execSync(`git -C "${REPO_ROOT}" worktree add -b ${branch} "${worktreePath}" origin/main`, { stdio: 'inherit' });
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
  // The backend generates the CLI-specific invocation script.
  const repoRootAbs = path.resolve(REPO_ROOT);
  const backend = getBackend();
  const runScript = backend.buildRunScript({ worktreePath, repoRootAbs, role, issueNumber });

  const runPath = path.join(worktreePath, 'run.sh');
  fs.writeFileSync(runPath, runScript);
  fs.chmodSync(runPath, 0o755);
}

module.exports = { create, remove, writeFiles };
