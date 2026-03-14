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
