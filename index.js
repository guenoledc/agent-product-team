'use strict';

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// --- Load .agent-poller from cwd (before requiring other modules) ---
const configPath = path.join(process.cwd(), '.agent-poller');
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
  console.error('[poller] Run `claude-agent-poller-setup` to create .agent-poller, or set variables manually.');
  process.exit(1);
}

// --- Validate required GitHub labels exist ---
const { getMissingLabels } = require('./lib/setup-labels');
const missingLabels = getMissingLabels(process.env.GH_REPO);
if (missingLabels.length) {
  console.error(`[poller] ERROR: Required GitHub labels are missing in ${process.env.GH_REPO}: ${missingLabels.join(', ')}`);
  console.error('[poller] Run `claude-agent-poller-setup` to create them.');
  process.exit(1);
}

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

// Runs a gh CLI command against the configured repo and returns parsed JSON.
function gh(args) {
  return JSON.parse(
    execSync(`gh ${args} --repo ${REPO}`, { encoding: 'utf8' })
  );
}

// Runs a gh CLI command and discards output.
function ghSilent(cmd) {
  execSync(`gh ${cmd} --repo ${REPO}`, { stdio: 'ignore' });
}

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
      ghSilent(`issue edit ${issueNumber} --remove-label agent-running`);
    } catch {
      // The agent may have already removed this label itself.
    }

    if (status === 'rate-limited') {
      state.recordRateLimit();
      const wait = state.minutesUntilReset();
      console.log(`[poller] Rate limit recorded. New agents paused for ~${wait} minute(s).`);
      try {
        ghSilent(
          `issue comment ${issueNumber} --body "Claude subscription rate limit reached. Poller will retry this issue automatically in ~${Math.ceil(wait / 60)}h."`
        );
      } catch { /* best-effort */ }
    }

    if (status === 'timeout') {
      try {
        ghSilent(
          `issue comment ${issueNumber} --body "Agent timed out after ${TIMEOUT_HOURS}h. Work may be incomplete — check the worktree branch issue-${issueNumber}."`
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
    epics = gh('issue list --state open --label epic --label orchestrated --json number,title');
  } catch (err) {
    console.error('[poller] Failed to list orchestrated epics:', err.message);
    return;
  }

  const [owner, repoName] = REPO.split('/');

  for (const epic of epics) {
    try {
      const result = JSON.parse(
        execSync(
          `gh api graphql -f query='{ repository(owner: "${owner}", name: "${repoName}") { issue(number: ${epic.number}) { subIssues(first: 100) { nodes { state } } } } }'`,
          { encoding: 'utf8' }
        )
      );
      const subIssues = result.data.repository.issue.subIssues.nodes;
      // Only close if at least one sub-issue exists and all are closed.
      if (subIssues.length > 0 && subIssues.every(i => i.state === 'CLOSED')) {
        console.log(`[poller] All sub-issues for epic #${epic.number} closed — closing epic.`);
        ghSilent(
          `issue close ${epic.number} --comment "All sub-tasks completed. Closing epic."`
        );
      }
    } catch (err) {
      console.error(`[poller] Error checking completion for epic #${epic.number}:`, err.message);
    }
  }
}

// Checks open issues labelled 'blocked' to see if all their GitHub-native blockers
// have been closed. When blocked_by reaches zero, the 'blocked' label is removed.
function checkBlockedIssues() {
  let blocked;
  try {
    blocked = gh('issue list --state open --label blocked --json number');
  } catch (err) {
    console.error('[poller] Failed to list blocked issues:', err.message);
    return;
  }

  for (const issue of blocked) {
    try {
      const details = JSON.parse(
        execSync(`gh api repos/${REPO}/issues/${issue.number}`, { encoding: 'utf8' })
      );
      const deps = details.issue_dependencies_summary;
      // Skip issues with no GitHub blocking relationships — blocked for other reasons.
      if (!deps || deps.total_blocked_by === 0) continue;
      if (deps.blocked_by === 0) {
        console.log(`[poller] All blockers resolved for issue #${issue.number} — removing 'blocked' label.`);
        ghSilent(`issue edit ${issue.number} --remove-label blocked`);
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
        execSync(`gh api repos/${REPO}/issues/${issueNumber}`, { encoding: 'utf8' })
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
    questionEpics = gh('issue list --state open --label epic --label question --json number,comments');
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
        ghSilent(`issue edit ${issue.number} --remove-label question`);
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
    const issues = gh('issue list --state open --json number,title,labels');
    return issues.filter(i => {
      const names = i.labels.map(l => l.name);
      return !names.includes('agent-running') && !names.includes('blocked') && !names.includes('question');
    });
  } catch (err) {
    console.error('[poller] Failed to fetch issues:', err.message);
    return [];
  }
}

// Spawns an agent for a single issue: creates worktree, writes prompt, opens terminal.
function spawnAgent(issue) {
  const labelNames = issue.labels.map(l => l.name);
  const role = route(labelNames);
  if (!role) {
    console.log(`[poller] Issue #${issue.number} has no matching route — skipping.`);
    return;
  }

  console.log(`[poller] Spawning ${role} agent for issue #${issue.number}: "${issue.title}"`);

  // Fetch full issue details including comments for the prompt.
  let fullIssue;
  try {
    fullIssue = gh(`issue view ${issue.number} --json number,title,body,labels,comments`);
  } catch (err) {
    console.error(`[poller] Could not fetch details for issue #${issue.number}: ${err.message}`);
    return;
  }

  let worktreePath;
  try {
    worktreePath = worktree.create(issue.number);
  } catch (err) {
    console.error(`[poller] Could not create worktree for issue #${issue.number}: ${err.message}`);
    return;
  }

  const prompt = buildPrompt(role, fullIssue);
  worktree.writeFiles(worktreePath, { prompt, role, issueNumber: issue.number });

  // Mark the issue so the next poll cycle does not double-spawn.
  ghSilent(`issue edit ${issue.number} --add-label agent-running`);
  state.addAgent(issue.number, { role, worktree: worktreePath });

  const runScript = path.join(worktreePath, 'run.sh');
  openWindow(`[${role}] issue #${issue.number}`, runScript);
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

  issues.slice(0, available).forEach(spawnAgent);
}

console.log(`[poller] Starting — repo: ${REPO}, interval: ${POLL_MS}ms, max agents: ${MAX_AGENTS}`);

// Trigger an initial usage check and schedule periodic ones.
usage.triggerUsageCheck(() => {
  setInterval(usage.triggerUsageCheck, USAGE_CHECK_MS);

  poll();
  setInterval(poll, POLL_MS);
});
