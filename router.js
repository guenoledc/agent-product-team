'use strict';

const fs = require('fs');
const path = require('path');

// Built-in agents bundled with the tool.
const BUILTIN_AGENTS_DIR = path.join(__dirname, 'agents');

// Ordered routing table — first matching rule wins.
// More specific rules must come before more general ones.
const ROUTES = [
  {
    // Only orchestrate once — skip epics already marked as planned.
    role: 'orchestrator',
    match: (labels) => labels.includes('epic') && !labels.includes('orchestrated')
  },
  {
    // Reviewer takes priority over implementer — in-review is the furthest stage.
    role: 'reviewer',
    match: (labels) => labels.includes('in-review')
  },
  {
    // Quick issues (bugs, refactors) skip orchestration and security review.
    // They go straight to the implementer, then to the reviewer via in-review.
    role: 'implementer',
    match: (labels) => labels.includes('quick') && !labels.includes('in-review')
  },
  {
    // Security review is required before implementation.
    role: 'security',
    match: (labels) => labels.includes('task') && !labels.includes('security-reviewed')
  },
  {
    // Only implement when security-reviewed and not yet submitted for review.
    role: 'implementer',
    match: (labels) => labels.includes('task') && labels.includes('security-reviewed') && !labels.includes('in-review')
  }
];

// Returns the agent role for a given array of label objects or strings,
// or null if no route matches.
function route(labels) {
  const names = labels.map(l => (typeof l === 'string' ? l : l.name));
  const matched = ROUTES.find(r => r.match(names));
  return matched ? matched.role : null;
}

// Reads a file and returns its content, or null if it doesn't exist.
function tryRead(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  return fs.readFileSync(filePath, 'utf8');
}

// Builds the full prompt written to TASK.md in the agent's worktree.
// Composition order:
//   1. CLAUDE.md from cwd (project context preamble), if present
//   2. Built-in role agent prompt (workflow + architecture defaults)
//   3. Supplementary role file from AGENTS_DIR env var, if set and present
//   4. Current task section (issue details)
function buildPrompt(role, issue) {
  const parts = [];

  // 1. CLAUDE.md preamble — project-specific context injected before agent instructions.
  const claudeMd = tryRead(path.join(process.cwd(), 'CLAUDE.md'));
  if (claudeMd) {
    parts.push(claudeMd.trim());
    parts.push('---');
    parts.push('');
  }

  // 2. Built-in agent prompt.
  const builtinPrompt = fs.readFileSync(
    path.join(BUILTIN_AGENTS_DIR, `${role}.md`),
    'utf8'
  );
  parts.push(builtinPrompt.trim());

  // 3. Supplementary prompt from AGENTS_DIR env var (appended, not replacement).
  const supplementDir = process.env.AGENTS_DIR;
  const supplementContent = supplementDir
    ? tryRead(path.join(supplementDir, `${role}.md`))
    : null;
  if (supplementContent) {
    parts.push('');
    parts.push('---');
    parts.push('');
    parts.push(supplementContent.trim());
  }

  // 4. Current task section.
  const comments = (issue.comments || [])
    .map(c => `**@${c.author?.login || 'unknown'}** (${c.createdAt}):\n${c.body}`)
    .join('\n\n---\n\n');

  parts.push('');
  parts.push('---');
  parts.push('');
  parts.push('## Current Task');
  parts.push('');
  parts.push(`**Issue:** #${issue.number} — ${issue.title}`);
  parts.push(`**Repository:** ${process.env.GH_REPO}`);
  parts.push(`**Branch:** issue-${issue.number}`);
  parts.push('');
  parts.push('### Description');
  parts.push('');
  parts.push(issue.body || '_(no description provided)_');
  parts.push('');
  if (comments) {
    parts.push(`### Comments\n\n${comments}\n`);
  }
  parts.push('---');
  parts.push('');
  parts.push('Interpret ok, implement, go ahead, etc as approval to proceed to the next step. If you need more information, ask for it in the issue comments and wait for a response before proceeding.');
  parts.push('You must NEVER write application code yourself, only create tasks as instructed.');
  parts.push('Begin orchestrating this epic now following the plan. Your working directory is already set to the correct worktree branch.');

  return parts.join('\n');
}

module.exports = { route, buildPrompt };
