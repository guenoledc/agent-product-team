#!/usr/bin/env node
'use strict';

// Interactive setup: checks dependencies, detects terminal, auto-detects repo,
// writes .agent-poller config, and creates required GitHub labels.

const { execSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');

const { detectRepo } = require('../lib/detect-repo');
const { setupLabels } = require('../lib/setup-labels');
const { getBackend } = require('../lib/backends');

const CONFIG_FILE = path.join(process.cwd(), '.agent-poller');

// --- Helpers -----------------------------------------------------------------

function ask(rl, question) {
  return new Promise(resolve => rl.question(question, resolve));
}

function commandExists(cmd) {
  try {
    execSync(`which ${cmd}`, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function isWSL() {
  try {
    const content = fs.readFileSync('/proc/version', 'utf8');
    return /microsoft/i.test(content);
  } catch {
    return false;
  }
}

function wtExeAvailable() {
  try {
    execSync('which wt.exe', { stdio: 'ignore' });
    return true;
  } catch {
    try {
      execSync('where.exe wt', { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }
}

function iterm2Available() {
  return (
    fs.existsSync('/Applications/iTerm.app') ||
    fs.existsSync(path.join(os.homedir(), 'Applications/iTerm.app'))
  );
}

// Reads the existing .agent-poller file into a key→value map.
function readConfig() {
  if (!fs.existsSync(CONFIG_FILE)) return {};
  const map = {};
  fs.readFileSync(CONFIG_FILE, 'utf8').split('\n').forEach(line => {
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (m) map[m[1]] = m[2].replace(/^["']|["']$/g, '');
  });
  return map;
}

// Appends or updates a key in .agent-poller.
function writeConfigKey(key, value) {
  let content = fs.existsSync(CONFIG_FILE) ? fs.readFileSync(CONFIG_FILE, 'utf8') : '';
  const re = new RegExp(`^${key}=.*$`, 'm');
  const line = `${key}=${value}`;
  if (re.test(content)) {
    content = content.replace(re, line);
  } else {
    content = content ? `${content.trimEnd()}\n${line}\n` : `${line}\n`;
  }
  fs.writeFileSync(CONFIG_FILE, content);
}

// --- Main --------------------------------------------------------------------

async function main() {
  console.log('\n=== claude-agent-poller setup ===\n');

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  // 0. Select agent CLI backend
  const existingConfig = readConfig();
  const cliOptions = [
    { key: 'claude', label: 'Claude Code CLI (claude)' },
    { key: 'copilot', label: 'GitHub Copilot CLI (copilot)' }
  ];
  console.log('Agent CLI backend:');
  cliOptions.forEach((o, i) => console.log(`  ${i + 1}) ${o.label}`));
  const defaultCliIdx = existingConfig.AGENT_CLI === 'copilot' ? 1 : 0;
  const cliAnswer = await ask(rl, `\nSelect agent CLI [1-${cliOptions.length}] (default: ${defaultCliIdx + 1}): `);
  const chosenCli = cliOptions[Math.max(0, Math.min(cliOptions.length - 1, (parseInt(cliAnswer) || defaultCliIdx + 1) - 1))];
  writeConfigKey('AGENT_CLI', chosenCli.key);
  process.env.AGENT_CLI = chosenCli.key;
  console.log(`  → AGENT_CLI=${chosenCli.key} written to .agent-poller`);

  const backend = getBackend();

  // 1. Check system dependencies
  console.log('\nChecking dependencies...');

  if (!commandExists('gh')) {
    console.error('\n✗ `gh` CLI not found. Install it from https://cli.github.com/ and run `gh auth login`.');
    rl.close();
    process.exit(1);
  }
  console.log('  ✓ gh CLI found');

  if (!commandExists(backend.binary)) {
    console.error(`\n✗ \`${backend.binary}\` CLI not found. Install from: ${backend.installUrl}`);
    rl.close();
    process.exit(1);
  }
  console.log(`  ✓ ${backend.binary} CLI found`);

  // 2. Detect terminal options
  console.log('\nDetecting available terminals...');

  const wsl = isWSL();
  const options = [];

  if (!wsl) {
    if (iterm2Available()) {
      options.push({ key: 'iterm2', label: 'iTerm2 (macOS)' });
    }
    options.push({ key: 'terminal.app', label: 'Terminal.app (macOS)' });
  }

  if (commandExists('tmux')) {
    options.push({ key: 'tmux', label: 'tmux (cross-platform)' });
  } else {
    console.log('  (tmux not found — install with `brew install tmux` or `apt install tmux` to enable it)');
  }

  if (wsl && wtExeAvailable()) {
    options.push({ key: 'windows-terminal', label: 'Windows Terminal (WSL)' });
  }

  options.push({ key: 'headless', label: 'Headless (background process, no visible window)' });

  console.log('\nAvailable terminal options:');
  options.forEach((o, i) => console.log(`  ${i + 1}) ${o.label} [${o.key}]`));

  const existingTerminal = existingConfig.TERMINAL;
  const defaultIdx = existingTerminal
    ? options.findIndex(o => o.key === existingTerminal)
    : 0;

  const answer = await ask(rl, `\nSelect terminal [1-${options.length}] (default: ${defaultIdx + 1}): `);
  const chosen = options[Math.max(0, Math.min(options.length - 1, (parseInt(answer) || defaultIdx + 1) - 1))];
  writeConfigKey('TERMINAL', chosen.key);
  console.log(`  → TERMINAL=${chosen.key} written to .agent-poller`);

  // 3. Detect or confirm GH_REPO
  console.log('\nDetecting GitHub repository...');

  let repo = existingConfig.GH_REPO || detectRepo();
  if (repo) {
    const confirm = await ask(rl, `  Detected repo: ${repo}. Use this? [Y/n]: `);
    if (confirm.trim().toLowerCase() === 'n') {
      repo = (await ask(rl, '  Enter GitHub repo (owner/repo): ')).trim();
    }
  } else {
    repo = (await ask(rl, '  Could not auto-detect. Enter GitHub repo (owner/repo): ')).trim();
  }

  writeConfigKey('GH_REPO', repo);
  console.log(`  → GH_REPO=${repo} written to .agent-poller`);

  // 4. Create GitHub labels
  console.log(`\nCreating required GitHub labels in ${repo}...`);
  const { created, existing, failed } = setupLabels(repo);

  if (created.length) console.log(`  ✓ Created: ${created.join(', ')}`);
  if (existing.length) console.log(`  · Already exist: ${existing.join(', ')}`);
  if (failed.length) console.error(`  ✗ Failed to create: ${failed.join(', ')}`);

  rl.close();

  console.log('\n=== Setup complete ===');
  console.log(`Config written to: ${CONFIG_FILE}`);
  console.log('Next steps:');
  console.log('  1. Edit .agent-poller to set POLL_INTERVAL_MS, MAX_CONCURRENT_AGENTS, WORKTREE_BASE_DIR, COOLDOWN_HOURS, DEFAULT_MODEL');
  console.log('  2. Ensure CLAUDE.md exists at the project root with project context');
  console.log('  3. Run: npx claude-agent-poller\n');

  if (failed.length) process.exit(1);
}

main().catch(err => {
  console.error('Setup failed:', err.message);
  process.exit(1);
});
