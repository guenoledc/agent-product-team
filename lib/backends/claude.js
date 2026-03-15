'use strict';

module.exports = {
  name: 'claude',
  binary: 'claude',
  installUrl: 'https://claude.ai/claude-code',

  // Claude reads prompt from stdin.
  buildRunScript({ worktreePath, repoRootAbs, role, issueNumber }) {
    return [
      '#!/bin/bash',
      '# Do not use -e: we need to reach the status-file write even when claude exits non-zero.',
      'set -uo pipefail',
      '',
      '# Load .apteam config from project root',
      `[ -f "${repoRootAbs}/.apteam" ] && set -a && source "${repoRootAbs}/.apteam" && set +a`,
      '',
      '# Dual-profile support: if GH_REPO_TOKEN is set, create a gh wrapper that injects',
      '# the token only for gh commands, without polluting the env for the agent CLI.',
      'if [ -n "${GH_REPO_TOKEN:-}" ]; then',
      '  _REAL_GH="$(command -v gh)"',
      '  _GH_WRAPPER_DIR="$(mktemp -d)"',
      '  printf \'#!/bin/bash\\nexec env GH_TOKEN="$GH_REPO_TOKEN" "%s" "$@"\\n\' "$_REAL_GH" > "$_GH_WRAPPER_DIR/gh"',
      '  chmod +x "$_GH_WRAPPER_DIR/gh"',
      '  export PATH="$_GH_WRAPPER_DIR:$PATH"',
      'fi',
      '',
      '# Unset CLAUDECODE so the claude CLI does not refuse to start inside a parent session.',
      'unset CLAUDECODE',
      '',
      `echo "[Agent: ${role} / issue #${issueNumber}] Started at $(date)"`,
      `cd "${worktreePath}"`,
      '',
      '# Set git commit author to the agent role — env vars are process-scoped,',
      '# safe for concurrent worktrees (git config would affect the whole repo).',
      `export GIT_AUTHOR_NAME="${role.charAt(0).toUpperCase() + role.slice(1)} Agent"`,
      `export GIT_COMMITTER_NAME="${role.charAt(0).toUpperCase() + role.slice(1)} Agent"`,
      `export GIT_AUTHOR_EMAIL="${role}-agent@agent.noreply"`,
      `export GIT_COMMITTER_EMAIL="${role}-agent@agent.noreply"`,
      '',
      '# Resolve model: role-specific override takes precedence over DEFAULT_MODEL.',
      `MODEL="\${MODEL_${role.toUpperCase()}:-\$DEFAULT_MODEL}"`,
      '# Run claude, tee output to terminal AND a log file for rate-limit detection.',
      "claude -p --model \"$MODEL\" --allowedTools 'Bash(git:*),Bash(gh:*),Read,Write,Edit,Glob,Grep' < TASK.md 2>&1 | tee .agent-output",
      '# PIPESTATUS[0] is claude exit code; PIPESTATUS[1] is tee (always 0).',
      'CLI_EXIT=${PIPESTATUS[0]}',
      '',
      '# Detect rate limit by scanning output for known CLI messages.',
      'if grep -qiE "rate.?limit|usage.?limit|too many requests|over.?capacity|claude\\.ai/upgrade|quota exceeded|exceeded your usage" .agent-output; then',
      '  echo "rate-limited" > .agent-status',
      `  echo "[Agent: ${role} / issue #${issueNumber}] Rate limited at $(date)"`,
      'elif [ "$CLI_EXIT" -eq 0 ]; then',
      '  echo "completed" > .agent-status',
      `  echo "[Agent: ${role} / issue #${issueNumber}] Completed at $(date)"`,
      'else',
      '  echo "error:$CLI_EXIT" > .agent-status',
      `  echo "[Agent: ${role} / issue #${issueNumber}] Exited with error $CLI_EXIT at $(date)"`,
      'fi'
    ].join('\n');
  },

  // Claude supports proactive usage checking via `claude /usage`.
  supportsUsageCheck: true,

  // Rate-limit grep pattern for reactive detection.
  rateLimitPattern: 'rate.?limit|usage.?limit|too many requests|over.?capacity|claude\\.ai/upgrade|quota exceeded|exceeded your usage',
};
