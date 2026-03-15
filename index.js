'use strict';

const fs = require('fs');
const path = require('path');

// --- Load .apteam config from cwd (before requiring other modules) ---
const configPath = path.join(process.cwd(), '.apteam');
if (fs.existsSync(configPath)) {
  fs.readFileSync(configPath, 'utf8').split('\n').forEach(line => {
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    // Do not override variables already set in the environment.
    if (m && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  });
}

// --- Auto-detect GH_REPO from .git/config if not set ---
if (!process.env.GH_REPO) {
  const { detectRepo } = require('./lib/detect-repo');
  const detected = detectRepo();
  if (detected) {
    process.env.GH_REPO = detected;
    console.log(`[poller] Auto-detected repo: ${detected}`);
  }
}

// --- PID file guard: prevent multiple poller instances ---
const PID_FILE = path.join(process.cwd(), 'poller.pid');
if (fs.existsSync(PID_FILE)) {
  const existingPid = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
  try {
    process.kill(existingPid, 0); // throws if process does not exist
    console.error(`[poller] Already running (PID ${existingPid}). Exiting.`);
    process.exit(1);
  } catch {
    // Stale PID file — previous instance no longer running, safe to proceed.
    fs.unlinkSync(PID_FILE);
  }
}
fs.writeFileSync(PID_FILE, String(process.pid));
process.on('exit', () => { try { fs.unlinkSync(PID_FILE); } catch {} });
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

// --- Validate all required env vars before doing anything else ---
const REQUIRED_VARS = [
  'GH_REPO',
  'POLL_INTERVAL_MS',
  'MAX_CONCURRENT_AGENTS',
  'WORKTREE_BASE_DIR',
  'COOLDOWN_HOURS',
  'DEFAULT_MODEL'
];

const missing = REQUIRED_VARS.filter(k => !process.env[k]);
if (missing.length) {
  console.error(`[poller] ERROR: Missing required environment variables: ${missing.join(', ')}`);
  console.error('[poller] Run `apteam-setup` to create .apteam, or set variables manually.');
  process.exit(1);
}

// --- Validate required GitHub labels exist ---
const { getMissingLabels } = require('./lib/setup-labels');
const missingLabels = getMissingLabels(process.env.GH_REPO);
if (missingLabels.length) {
  console.error(`[poller] ERROR: Required GitHub labels are missing in ${process.env.GH_REPO}: ${missingLabels.join(', ')}`);
  console.error('[poller] Run `apteam-setup` to create them.');
  process.exit(1);
}

const { gh, ghSilent, ghRaw } = require('./lib/gh');
const state = require('./state');
const { route, buildPrompt } = require('./router');
const worktree = require('./worktree');
const { openWindow } = require('./terminal');
const usage = require('./usage');

const POLL_MS = Number(process.env.POLL_INTERVAL_MS);
const MAX_AGENTS = Number(process.env.MAX_CONCURRENT_AGENTS);
const TIMEOUT_HOURS = Number(process.env.AGENT_TIMEOUT_HOURS || 8);
const USAGE_CHECK_MS = Number(process.env.USAGE_CHECK_INTERVAL_MS || 1_800_000); // 30 min default
const REPO = process.env.GH_REPO;

// Checks all agents tracked in state.json.
// Agents that have written .agent-status (done) or exceeded the timeout are cleaned up.
function checkActiveAgents() {
  const agents = state.getAgents();

  for (const [issueNumber, agent] of Object.entries(agents)) {
    const statusFile = path.join(agent.worktree, '.agent-status');
    const elapsedHours = (Date.now() - new Date(agent.startedAt).getTime()) / 3_600_000;
    const timedOut = elapsedHours > TIMEOUT_HOURS;

    if (!fs.existsSync(statusFile) && !timedOut) continue;

    const status = fs.existsSync(statusFile)
      ? fs.readFileSync(statusFile, 'utf8').trim()
      : 'timeout';

    console.log(`[poller] Agent for issue #${issueNumber} finished with status: ${status}`);

    try {
      ghSilent(`issue edit ${issueNumber} --remove-label agent-running`, REPO);
    } catch {
      // The agent may have already removed this label itself.
    }

    if (status === 'rate-limited') {
      state.recordRateLimit();
      const wait = state.minutesUntilReset();
      console.log(`[poller] Rate limit recorded. New agents paused for ~${wait} minute(s).`);
      try {
        ghSilent(
          `issue comment ${issueNumber} --body "Claude subscription rate limit reached. Poller will retry this issue automatically in ~${Math.ceil(wait / 60)}h."`,
          REPO
        );
      } catch { /* best-effort */ }
    }

    if (status === 'timeout') {
      try {
        ghSilent(
          `issue comment ${issueNumber} --body "Agent timed out after ${TIMEOUT_HOURS}h. Work may be incomplete — check the worktree branch issue-${issueNumber}."`,
          REPO
        );
      } catch { /* best-effort */ }
    }

    worktree.remove(issueNumber);
    state.removeAgent(issueNumber);
  }
}

// Closes any orchestrated epics whose sub-issues (GitHub-native) are all closed.
function checkEpicCompletion() {
  let epics;
  try {
    epics = gh('issue list --state open --label epic --label orchestrated --json number,title', REPO);
  } catch (err) {
    console.error('[poller] Failed to list orchestrated epics:', err.message);
    return;
  }

  const [owner, repoName] = REPO.split('/');

  for (const epic of epics) {
    try {
      const result = JSON.parse(
        ghRaw(
          `api graphql -f query='{ repository(owner: "${owner}", name: "${repoName}") { issue(number: ${epic.number}) { subIssues(first: 100) { nodes { state } } } } }'`
        )
      );
      const subIssues = result.data.repository.issue.subIssues.nodes;
      // Only close if at least one sub-issue exists and all are closed.
      if (subIssues.length > 0 && subIssues.every(i => i.state === 'CLOSED')) {
        console.log(`[poller] All sub-issues for epic #${epic.number} closed — closing epic.`);
        ghSilent(
          `issue close ${epic.number} --comment "All sub-tasks completed. Closing epic."`,
          REPO
        );
      }
    } catch (err) {
      console.error(`[poller] Error checking completion for epic #${epic.number}:`, err.message);
    }
  }
}

// Checks open issues labelled 'blocked' to see if all their GitHub-native blockers
// have been closed. When blocked_by reaches zero, the 'blocked' label is removed.
// Fallback: if the addBlockedBy mutation failed (total_blocked_by === 0), parse the
// orchestrator's "blocked by #N" comment and check the referenced issue's state directly.
function checkBlockedIssues() {
  let blocked;
  try {
    blocked = gh('issue list --state open --label blocked --json number,comments', REPO);
  } catch (err) {
    console.error('[poller] Failed to list blocked issues:', err.message);
    return;
  }

  for (const issue of blocked) {
    try {
      const details = JSON.parse(
        ghRaw(`api repos/${REPO}/issues/${issue.number}`)
      );
      const deps = details.issue_dependencies_summary;

      if (deps && deps.total_blocked_by > 0) {
        // GitHub-native blocking relationship exists — use it.
        if (deps.blocked_by === 0) {
          console.log(`[poller] All blockers resolved for issue #${issue.number} — removing 'blocked' label.`);
          ghSilent(`issue edit ${issue.number} --remove-label blocked`, REPO);
        }
        continue;
      }

      // Fallback: addBlockedBy mutation may have failed. Parse the orchestrator comment
      // for "blocked by #N" references and check those issues directly.
      const comments = issue.comments || [];
      const blockerComment = comments.find(c =>
        c.body && c.body.includes('Orchestrator Agent') && /blocked by #\d+/.test(c.body)
      );
      if (!blockerComment) continue;

      const blockerNumbers = [...blockerComment.body.matchAll(/blocked by #(\d+)/g)].map(m => m[1]);
      const allClosed = blockerNumbers.length > 0 && blockerNumbers.every(n => {
        try {
          const ref = JSON.parse(ghRaw(`api repos/${REPO}/issues/${n}`));
          return ref.state === 'closed';
        } catch {
          return false;
        }
      });

      if (allClosed) {
        console.log(`[poller] All comment-tracked blockers resolved for issue #${issue.number} — removing 'blocked' label.`);
        ghSilent(`issue edit ${issue.number} --remove-label blocked`, REPO);
      }
    } catch (err) {
      console.error(`[poller] Error checking blocked status for issue #${issue.number}:`, err.message);
    }
  }
}

// Scans the worktree base directory for issue-{N} directories whose issues are
// now closed. Removes any found, covering cases where the poller was restarted
// and lost state before it could clean up after an agent.
function cleanOrphanedWorktrees() {
  const base = process.env.WORKTREE_BASE_DIR;
  const resolvedBase = path.isAbsolute(base)
    ? base
    : path.resolve(process.cwd(), base);

  let entries;
  try {
    entries = fs.readdirSync(resolvedBase);
  } catch {
    return; // base dir doesn't exist yet — nothing to clean
  }

  for (const entry of entries) {
    const match = entry.match(/^issue-(\d+)$/);
    if (!match) continue;
    const issueNumber = match[1];

    // Skip worktrees the poller is still actively tracking.
    if (state.getAgents()[issueNumber]) continue;

    try {
      const issue = JSON.parse(
        ghRaw(`api repos/${REPO}/issues/${issueNumber}`)
      );
      if (issue.state === 'closed') {
        console.log(`[poller] Removing orphaned worktree for closed issue #${issueNumber}`);
        worktree.remove(issueNumber);
      }
    } catch (err) {
      console.warn(`[poller] Could not check issue #${issueNumber} for orphan cleanup: ${err.message}`);
    }
  }
}

// Monitors open epics with the `question` label awaiting plan review.
// When a new user comment appears since the last check, removes the `question`
// label so the orchestrator is re-triggered.
function checkQuestionEpics() {
  let questionEpics;
  try {
    questionEpics = gh('issue list --state open --label epic --label question --json number,comments', REPO);
  } catch (err) {
    console.error('[poller] Failed to list question epics:', err.message);
    return;
  }

  for (const issue of questionEpics) {
    // Skip epics currently being processed by an agent.
    if (state.getAgents()[String(issue.number)]) continue;

    const currentCount = (issue.comments || []).length;
    const lastCount = state.getQuestionEpicCount(issue.number);

    if (lastCount === null) {
      // First time seeing this epic in question state — record baseline.
      state.trackQuestionEpic(issue.number, currentCount);
      console.log(`[poller] Tracking plan review for epic #${issue.number} (${currentCount} comment(s)).`);
    } else if (currentCount > lastCount) {
      // New comment(s) detected — remove question label to re-trigger orchestrator.
      console.log(`[poller] New comment on epic #${issue.number} — re-triggering orchestrator for plan revision.`);
      try {
        ghSilent(`issue edit ${issue.number} --remove-label question`, REPO);
        state.removeQuestionEpic(issue.number);
      } catch (err) {
        console.error(`[poller] Failed to remove question label from epic #${issue.number}:`, err.message);
      }
    }
  }
}

// Fetches open issues that are not currently locked (agent-running, blocked, question).
function fetchEligibleIssues() {
  try {
    const issues = gh('issue list --state open --json number,title,labels', REPO);
    return issues
      .filter(i => {
        const names = i.labels.map(l => l.name);
        return !names.includes('agent-running')
          && !names.includes('blocked')
          && !names.includes('question')
          && !names.includes('orchestrated'); // epics are monitored by checkEpicCompletion once orchestrated
      })
      .sort((a, b) => a.number - b.number);
  } catch (err) {
    console.error('[poller] Failed to fetch issues:', err.message);
    return [];
  }
}

// Spawns an agent for a single issue: creates worktree, writes prompt, opens terminal.
// Returns true if a slot was consumed, false if the issue was skipped.
function spawnAgent(issue) {
  const labelNames = issue.labels.map(l => l.name);
  const role = route(labelNames);
  if (!role) {
    console.log(`[poller] Issue #${issue.number} has no matching route — skipping.`);
    return false;
  }

  console.log(`[poller] Spawning ${role} agent for issue #${issue.number}: "${issue.title}"`);

  // Fetch full issue details including comments for the prompt.
  let fullIssue;
  try {
    fullIssue = gh(`issue view ${issue.number} --json number,title,body,labels,comments`, REPO);
  } catch (err) {
    console.error(`[poller] Could not fetch details for issue #${issue.number}: ${err.message}`);
    return false;
  }

  let worktreePath;
  try {
    worktreePath = worktree.create(issue.number);
  } catch (err) {
    console.error(`[poller] Could not create worktree for issue #${issue.number}: ${err.message}`);
    return false;
  }

  const prompt = buildPrompt(role, fullIssue);
  worktree.writeFiles(worktreePath, { prompt, role, issueNumber: issue.number });

  // Mark the issue so the next poll cycle does not double-spawn.
  ghSilent(`issue edit ${issue.number} --add-label agent-running`, REPO);
  state.addAgent(issue.number, { role, worktree: worktreePath });

  const runScript = path.join(worktreePath, 'run.sh');
  openWindow(`[${role}] issue #${issue.number}`, runScript);
  return true;
}

// One polling cycle.
function poll() {
  console.log(`\n[poller] === Cycle at ${new Date().toISOString()} ===`);

  // 1. Check Claude subscription capacity.
  if (usage.isOverCapacityThreshold()) {
    const resetAt = usage.getResetAt();
    const resetMsg = resetAt ? ` Resets at ${resetAt.toISOString()}.` : '';
    console.log(`[poller] Usage over threshold — not spawning new agents.${resetMsg}`);
    return;
  }

  // 2. Clean up any agents that have finished or timed out.
  checkActiveAgents();

  // 3. Close any orchestrated epics whose sub-tasks are all done.
  checkEpicCompletion();

  // 4. Unblock issues whose GitHub-native blockers are all resolved.
  checkBlockedIssues();

  // 5. Re-trigger orchestrator on epics awaiting plan review when user comments.
  checkQuestionEpics();

  // 6. Remove worktrees for closed issues not tracked in state (orphan cleanup).
  cleanOrphanedWorktrees();

  // 7. Check available capacity.
  const activeCount = Object.keys(state.getAgents()).length;
  const available = MAX_AGENTS - activeCount;
  if (available <= 0) {
    console.log(`[poller] All ${MAX_AGENTS} agent slot(s) in use. Waiting.`);
    return;
  }

  // 8. Fetch issues and fill available slots.
  const issues = fetchEligibleIssues();
  console.log(`[poller] ${issues.length} eligible issue(s) found. ${available} slot(s) available.`);

  let spawned = 0;
  for (const issue of issues) {
    if (spawned >= available) break;
    if (spawnAgent(issue)) spawned++;
  }
}

console.log(`[poller] Starting — repo: ${REPO}, interval: ${POLL_MS}ms, max agents: ${MAX_AGENTS}`);
console.log(`[poller] Press Enter to trigger an immediate poll cycle.`);

// Guard to prevent overlapping poll cycles triggered by both the interval and keystrokes.
let polling = false;

function safePoll() {
  if (polling) {
    console.log('[poller] Poll already running — skipping.');
    return;
  }
  polling = true;
  try {
    poll();
  } finally {
    polling = false;
  }
}

// Allow the user to force an immediate poll by pressing Enter.
// Only active when stdin is a TTY (i.e. not when running headless/piped).
if (process.stdin.isTTY) {
  process.stdin.setRawMode(false);
  process.stdin.resume();
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (key) => {
    // Ctrl+C should still exit cleanly.
    if (key === '\u0003') process.exit(0);
    if (key === '\r' || key === '\n') {
      console.log('[poller] Manual poll triggered.');
      safePoll();
    }
  });
}

// Trigger an initial usage check and schedule periodic ones.
usage.triggerUsageCheck(() => {
  setInterval(usage.triggerUsageCheck, USAGE_CHECK_MS);

  safePoll();
  setInterval(safePoll, POLL_MS);
});
