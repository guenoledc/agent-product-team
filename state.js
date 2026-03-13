'use strict';

const fs = require('fs');
const path = require('path');

// State is persisted in the project root (cwd), not inside node_modules.
const STATE_FILE = path.join(process.cwd(), 'poller-state.json');

const DEFAULT_STATE = {
  rateLimitHitAt: null,
  activeAgents: {},
  // Tracks comment counts for epics waiting on plan review (question label).
  // Shape: { [issueNumber]: { commentCount: N } }
  questionEpics: {}
};

function load() {
  if (!fs.existsSync(STATE_FILE)) return { ...DEFAULT_STATE };
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { ...DEFAULT_STATE };
  }
}

function save(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function isRateLimited() {
  const { rateLimitHitAt } = load();
  if (!rateLimitHitAt) return false;
  const cooldownMs = Number(process.env.COOLDOWN_HOURS) * 60 * 60 * 1000;
  return Date.now() - new Date(rateLimitHitAt).getTime() < cooldownMs;
}

// Returns minutes remaining in the cooldown window.
function minutesUntilReset() {
  const { rateLimitHitAt } = load();
  if (!rateLimitHitAt) return 0;
  const cooldownMs = Number(process.env.COOLDOWN_HOURS) * 60 * 60 * 1000;
  const remaining = cooldownMs - (Date.now() - new Date(rateLimitHitAt).getTime());
  return Math.max(0, Math.ceil(remaining / 60000));
}

function recordRateLimit() {
  const state = load();
  state.rateLimitHitAt = new Date().toISOString();
  save(state);
}

function clearRateLimit() {
  const state = load();
  state.rateLimitHitAt = null;
  save(state);
}

function addAgent(issueNumber, { role, worktree }) {
  const state = load();
  state.activeAgents[String(issueNumber)] = {
    role,
    worktree,
    startedAt: new Date().toISOString()
  };
  save(state);
}

function removeAgent(issueNumber) {
  const state = load();
  delete state.activeAgents[String(issueNumber)];
  save(state);
}

function getAgents() {
  return load().activeAgents;
}

// Records the current comment count for a question-labelled epic.
function trackQuestionEpic(issueNumber, commentCount) {
  const s = load();
  if (!s.questionEpics) s.questionEpics = {};
  s.questionEpics[String(issueNumber)] = { commentCount };
  save(s);
}

// Returns the tracked comment count for a question epic, or null if not tracked.
function getQuestionEpicCount(issueNumber) {
  const s = load();
  const entry = (s.questionEpics || {})[String(issueNumber)];
  return entry ? entry.commentCount : null;
}

// Removes a question epic from tracking (issue resolved or label removed).
function removeQuestionEpic(issueNumber) {
  const s = load();
  if (s.questionEpics) delete s.questionEpics[String(issueNumber)];
  save(s);
}

module.exports = {
  isRateLimited,
  minutesUntilReset,
  recordRateLimit,
  clearRateLimit,
  addAgent,
  removeAgent,
  getAgents,
  trackQuestionEpic,
  getQuestionEpicCount,
  removeQuestionEpic
};
