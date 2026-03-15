'use strict';

const { ghRaw } = require('./gh');

// Required labels with display colors.
const REQUIRED_LABELS = [
  { name: 'epic',               color: '0075ca', description: 'Large feature broken into tasks' },
  { name: 'task',               color: 'd93f0b', description: 'Single implementable unit of work' },
  { name: 'quick',              color: 'e99695', description: 'Bug fix or refactor — skips orchestration and security review' },
  { name: 'security-reviewed',  color: 'e4e669', description: 'Security Advisor review complete' },
  { name: 'in-review',          color: 'bfd4f2', description: 'PR open and under review' },
  { name: 'agent-running',      color: 'f9d0c4', description: 'An agent is currently working on this issue' },
  { name: 'blocked',            color: 'b60205', description: 'Waiting on another issue to be resolved' },
  { name: 'question',           color: 'cc317c', description: 'Agent needs a user decision' },
  { name: 'orchestrated',       color: '0e8a16', description: 'Epic broken into tasks by the orchestrator' }
];

// Creates any missing labels in the GitHub repo.
// Returns { created: string[], existing: string[], failed: string[] }.
function setupLabels(repo) {
  const created = [];
  const existing = [];
  const failed = [];

  for (const label of REQUIRED_LABELS) {
    try {
      ghRaw(
        `label create "${label.name}" --color "${label.color}" --description "${label.description}" --repo "${repo}"`,
        { stdio: 'ignore' }
      );
      created.push(label.name);
    } catch {
      // gh label create exits non-zero if the label already exists.
      // Verify it actually exists before treating this as a success.
      try {
        ghRaw(`label list --repo "${repo}" --json name -q ".[] | select(.name==\\"${label.name}\\") | .name"`, { stdio: 'ignore' });
        existing.push(label.name);
      } catch {
        failed.push(label.name);
      }
    }
  }

  return { created, existing, failed };
}

// Returns the names of any required labels that are missing from the repo.
function getMissingLabels(repo) {
  try {
    const raw = ghRaw(`label list --repo "${repo}" --json name -q ".[].name"`);
    const present = new Set(raw.trim().split('\n').filter(Boolean));
    return REQUIRED_LABELS.map(l => l.name).filter(n => !present.has(n));
  } catch {
    return REQUIRED_LABELS.map(l => l.name);
  }
}

module.exports = { setupLabels, getMissingLabels, REQUIRED_LABELS };
