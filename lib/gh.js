'use strict';

const { execSync } = require('child_process');

// Builds an env object that injects GH_TOKEN from GH_REPO_TOKEN when set.
// This allows a separate GitHub account (e.g. a personal PAT) for repo
// operations while the agent CLI (Copilot/Claude) uses its own auth.
function ghEnv() {
  const token = process.env.GH_REPO_TOKEN || process.env.GH_TOKEN;
  if (!token) return undefined; // inherit default env (gh auth session)
  return { ...process.env, GH_TOKEN: token };
}

// Runs `gh {args} --repo {repo}` and returns parsed JSON.
function gh(args, repo) {
  return JSON.parse(
    execSync(`gh ${args} --repo ${repo}`, { encoding: 'utf8', env: ghEnv() })
  );
}

// Runs `gh {args} --repo {repo}` and discards output.
function ghSilent(args, repo) {
  execSync(`gh ${args} --repo ${repo}`, { stdio: 'ignore', env: ghEnv() });
}

// Runs `gh {cmd}` with token-injected env. Returns raw stdout string.
// Use for commands that don't follow the `--repo` pattern (e.g. `gh api`, `gh label`).
function ghRaw(cmd, opts = {}) {
  return execSync(`gh ${cmd}`, { encoding: 'utf8', env: ghEnv(), ...opts });
}

module.exports = { gh, ghSilent, ghRaw };
