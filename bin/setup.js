#!/usr/bin/env node
'use strict';

// Interactive setup: checks dependencies, detects terminal, auto-detects repo,
// writes .apteam config, and creates required GitHub labels.

const { execSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');

const { detectRepo } = require('../lib/detect-repo');
const { setupLabels } = require('../lib/setup-labels');
const { getBackend } = require('../lib/backends');

const CONFIG_FILE = path.join(process.cwd(), '.apteam');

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

// Reads the existing .apteam file into a key→value map.
function readConfig() {
  if (!fs.existsSync(CONFIG_FILE)) return {};
  const map = {};
  fs.readFileSync(CONFIG_FILE, 'utf8').split('\n').forEach(line => {
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (m) map[m[1]] = m[2].replace(/^["']|["']$/g, '');
  });
  return map;
}

// Appends or updates a key in .apteam.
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
  console.log('\n=== agent-product-team setup ===\n');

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
  console.log(`  → AGENT_CLI=${chosenCli.key} written to .apteam`);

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
  console.log(`  → TERMINAL=${chosen.key} written to .apteam`);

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
  console.log(`  → GH_REPO=${repo} written to .apteam`);

  // 4. Optional: separate GitHub token for repo operations (dual-profile support)
  console.log('\nDual-profile setup (optional):');
  console.log('  If your agent CLI (Copilot/Claude) is authenticated with an Enterprise');
  console.log('  Managed User (EMU) account, you can use a separate personal GitHub');
  console.log('  account for repo operations (issues, PRs, labels).');

  const existingToken = existingConfig.GH_REPO_TOKEN;
  if (existingToken) {
    const masked = existingToken.slice(0, 8) + '…' + existingToken.slice(-4);
    const keepToken = await ask(rl, `\n  Existing GH_REPO_TOKEN: ${masked}. Keep it? [Y/n]: `);
    if (keepToken.trim().toLowerCase() === 'n') {
      console.log('  Generate a fine-grained PAT at https://github.com/settings/personal-access-tokens');
      console.log('  Required permissions on the target repo:');
      console.log('    Issues: Read & Write');
      console.log('    Pull requests: Read & Write');
      console.log('    Contents: Read & Write');
      const token = await ask(rl, '  Paste your new GitHub PAT (or press Enter to remove): ');
      if (token.trim()) {
        writeConfigKey('GH_REPO_TOKEN', token.trim());
        process.env.GH_REPO_TOKEN = token.trim();
        console.log('  → GH_REPO_TOKEN updated in .apteam');
      } else {
        // User wants to remove the token — clear it from config and env.
        writeConfigKey('GH_REPO_TOKEN', '');
        delete process.env.GH_REPO_TOKEN;
        console.log('  → GH_REPO_TOKEN removed from .apteam');
      }
    } else {
      process.env.GH_REPO_TOKEN = existingToken;
      console.log('  → Keeping existing GH_REPO_TOKEN');
    }
  } else {
    const wantToken = await ask(rl, '\n  Use a separate GitHub account for repo operations? [y/N]: ');
    if (wantToken.trim().toLowerCase() === 'y') {
      console.log('  Generate a fine-grained PAT at https://github.com/settings/personal-access-tokens');
      console.log('  Required permissions on the target repo:');
      console.log('    Issues: Read & Write');
      console.log('    Pull requests: Read & Write');
      console.log('    Contents: Read & Write');
      const token = await ask(rl, '  Paste your GitHub PAT: ');
      if (token.trim()) {
        writeConfigKey('GH_REPO_TOKEN', token.trim());
        process.env.GH_REPO_TOKEN = token.trim();
        console.log('  → GH_REPO_TOKEN written to .apteam');
      } else {
        console.log('  → Skipped (no token entered).');
      }
    }
  }

  // 5. Create GitHub labels (uses GH_REPO_TOKEN if set above)
  console.log(`\nCreating required GitHub labels in ${repo}...`);
  const { created, existing, failed } = setupLabels(repo);

  if (created.length) console.log(`  ✓ Created: ${created.join(', ')}`);
  if (existing.length) console.log(`  · Already exist: ${existing.join(', ')}`);
  if (failed.length) console.error(`  ✗ Failed to create: ${failed.join(', ')}`);

  rl.close();

  // 6. Scaffold remaining config variables as commented defaults.
  //    Variables already set (uncommented) in .apteam are left untouched.
  const CONFIG_DEFAULTS = [
    { key: 'POLL_INTERVAL_MS',        value: '120000',              comment: 'How often to poll GitHub for new issues (milliseconds).' },
    { key: 'MAX_CONCURRENT_AGENTS',   value: '2',                   comment: 'Maximum number of agent windows to run concurrently.' },
    { key: 'WORKTREE_BASE_DIR',       value: '../project-worktrees', comment: 'Base directory for git worktrees (relative to project root, or absolute).' },
    { key: 'COOLDOWN_HOURS',          value: '5',                   comment: 'Hours to wait before retrying after a rate limit is hit.' },
    { key: 'DEFAULT_MODEL',           value: 'claude-sonnet-4-6',   comment: 'Default model used by all agents (required).' },
    { key: 'AGENT_TIMEOUT_HOURS',     value: '8',                   comment: 'Hours before an agent is considered timed out and its issue is re-queued.' },
    { key: 'MAX_USAGE_PERCENT',       value: '80',                  comment: 'Usage threshold — no new agents spawned above this percentage (Claude backend only).' },
    { key: 'USAGE_CHECK_INTERVAL_MS', value: '1800000',             comment: 'How often to refresh the subscription usage cache in ms (Claude backend only).' },
    { key: 'MODEL_REVIEWER',          value: 'claude-opus-4-6',     comment: 'Model override for the reviewer role.' },
    { key: 'MODEL_ORCHESTRATOR',      value: 'claude-sonnet-4-6',   comment: 'Model override for the orchestrator role.' },
    { key: 'MODEL_SECURITY',          value: 'claude-sonnet-4-6',   comment: 'Model override for the security advisor role.' },
    { key: 'MODEL_IMPLEMENTER',       value: 'claude-sonnet-4-6',   comment: 'Model override for the implementer role.' },
    { key: 'AGENTS_DIR',              value: './agents',             comment: 'Path to supplementary per-role .md files appended after built-in prompts.' },
  ];

  const currentConfig = readConfig();
  const content = fs.existsSync(CONFIG_FILE) ? fs.readFileSync(CONFIG_FILE, 'utf8') : '';
  const linesToAppend = [];

  for (const { key, value, comment } of CONFIG_DEFAULTS) {
    // Skip if the variable is already present (set or commented) in the file.
    const alreadyPresent = new RegExp(`^\\s*#?\\s*${key}=`, 'm').test(content);
    if (alreadyPresent) continue;

    linesToAppend.push(`\n# ${comment}`);
    linesToAppend.push(`# ${key}=${value}`);
  }

  if (linesToAppend.length) {
    fs.writeFileSync(CONFIG_FILE, content.trimEnd() + '\n' + linesToAppend.join('\n') + '\n');
    console.log('\n  Remaining config variables added as commented defaults in .apteam.');
  }

  console.log('\n=== Setup complete ===');
  console.log(`Config written to: ${CONFIG_FILE}`);
  console.log('Next steps:');
  console.log('  1. Review .apteam — uncomment and adjust any variables you need');
  console.log('  2. Ensure CLAUDE.md exists at the project root with project context');
  console.log('  3. Run: npx apteam\n');

  if (failed.length) process.exit(1);
}

main().catch(err => {
  console.error('Setup failed:', err.message);
  process.exit(1);
});
