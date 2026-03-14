'use strict';

module.exports = {
  name: 'copilot',
  binary: 'copilot',
  installUrl: 'https://gh.io/copilot-cli',

  // Copilot reads prompt as an inline -p argument (not stdin).
  buildRunScript({ worktreePath, repoRootAbs, role, issueNumber }) {
    return [
      '#!/bin/bash',
      '# Do not use -e: we need to reach the status-file write even when copilot exits non-zero.',
      'set -uo pipefail',
      '',
      '# Load .agent-poller config from project root',
      `[ -f "${repoRootAbs}/.agent-poller" ] && set -a && source "${repoRootAbs}/.agent-poller" && set +a`,
      '',
      `echo "[Agent: ${role} / issue #${issueNumber}] Started at $(date)"`,
      `cd "${worktreePath}"`,
      '',
      '# Resolve model: role-specific override takes precedence over DEFAULT_MODEL.',
      `MODEL="\${MODEL_${role.toUpperCase()}:-\$DEFAULT_MODEL}"`,
      '# Run copilot with prompt from TASK.md, tee output for rate-limit detection.',
      'copilot -p "$(cat TASK.md)" \\',
      '  --model "$MODEL" \\',
      "  --allow-tool 'shell(git:*)' --allow-tool 'shell(gh:*)' \\",
      "  --allow-tool 'write' --allow-tool 'edit' --allow-tool 'view' \\",
      "  --allow-tool 'glob' --allow-tool 'grep' \\",
      '  --allow-all-tools --no-ask-user --no-custom-instructions -s \\',
      '  2>&1 | tee .agent-output',
      '# PIPESTATUS[0] is copilot exit code; PIPESTATUS[1] is tee (always 0).',
      'CLI_EXIT=${PIPESTATUS[0]}',
      '',
      '# Detect rate limit by scanning output for known messages.',
      'if grep -qiE "rate.?limit|usage.?limit|too many requests|over.?capacity|quota exceeded|exceeded your usage" .agent-output; then',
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

  // Copilot CLI has no non-interactive usage check command.
  supportsUsageCheck: false,

  // Rate-limit grep pattern for reactive detection (no claude.ai/upgrade).
  rateLimitPattern: 'rate.?limit|usage.?limit|too many requests|over.?capacity|quota exceeded|exceeded your usage',
};
