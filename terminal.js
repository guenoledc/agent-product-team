'use strict';

const { execSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

function isITerm2Available() {
  // The app bundle is named iTerm.app even for iTerm2 3.x releases.
  return (
    fs.existsSync('/Applications/iTerm.app') ||
    fs.existsSync(path.join(os.homedir(), 'Applications/iTerm.app'))
  );
}

// Writes an AppleScript to a temp file and runs it with osascript.
// Using a file avoids shell-escaping issues when embedding the script inline.
function runAppleScript(script) {
  const tmpFile = path.join(os.tmpdir(), `poller-agent-${Date.now()}.scpt`);
  fs.writeFileSync(tmpFile, script);
  try {
    execSync(`osascript "${tmpFile}"`);
  } finally {
    fs.unlinkSync(tmpFile);
  }
}

// Opens a new iTerm2 window that runs `scriptPath`.
function openITerm2(label, scriptPath) {
  const shellPath = scriptPath.replace(/'/g, "'\\''");
  const script = `
tell application "iTerm"
  activate
  create window with default profile
  tell current session of current window
    write text "exec bash '${shellPath}'"
  end tell
end tell
`;
  runAppleScript(script);
  console.log(`[terminal] Opened iTerm2 window: ${label}`);
}

// Opens a new Terminal.app window that runs `scriptPath`.
function openTerminalApp(label, scriptPath) {
  const shellPath = scriptPath.replace(/'/g, "'\\''");
  const script = `
tell application "Terminal"
  activate
  do script "exec bash '${shellPath}'"
end tell
`;
  runAppleScript(script);
  console.log(`[terminal] Opened Terminal.app window: ${label}`);
}

// Opens a new tmux window that runs `scriptPath`.
// Creates a new session if no session is active.
function openTmux(label, scriptPath) {
  const shellPath = scriptPath.replace(/'/g, "'\\''");
  try {
    // Try to open a new window in the existing session.
    execSync(`tmux new-window -d -n "${label.replace(/"/g, '')}" "bash '${shellPath}'"`, { stdio: 'ignore' });
  } catch {
    // No active session — create one.
    execSync(`tmux new-session -d -s poller -n "${label.replace(/"/g, '')}" "bash '${shellPath}'"`, { stdio: 'ignore' });
  }
  console.log(`[terminal] Opened tmux window: ${label}`);
}

// Opens a new Windows Terminal tab that runs `scriptPath` (callable from WSL).
function openWindowsTerminal(label, scriptPath) {
  const shellPath = scriptPath.replace(/'/g, "'\\''");
  execSync(`wt.exe -w 0 new-tab wsl bash -c "bash '${shellPath}'"`, { stdio: 'ignore' });
  console.log(`[terminal] Opened Windows Terminal tab: ${label}`);
}

// Spawns `scriptPath` as a detached background process (no visible window).
// Works on all platforms. Output is discarded; the agent writes .agent-status on completion.
function openHeadless(label, scriptPath) {
  const child = spawn('bash', [scriptPath], {
    detached: true,
    stdio: 'ignore'
  });
  child.unref();
  console.log(`[terminal] Spawned headless agent: ${label} (PID ${child.pid})`);
}

// Opens a terminal window for the given script.
// Reads TERMINAL env var to select the backend:
//   iterm2          — iTerm2 (macOS)
//   terminal.app    — Terminal.app (macOS)
//   tmux            — tmux (cross-platform)
//   windows-terminal — Windows Terminal via wt.exe (WSL)
//   headless        — detached background process (all platforms)
// If unset, auto-detects: prefers iTerm2, falls back to Terminal.app on macOS.
function openWindow(label, scriptPath) {
  const backend = (process.env.TERMINAL || '').toLowerCase();

  switch (backend) {
    case 'iterm2':         return openITerm2(label, scriptPath);
    case 'terminal.app':   return openTerminalApp(label, scriptPath);
    case 'tmux':           return openTmux(label, scriptPath);
    case 'windows-terminal': return openWindowsTerminal(label, scriptPath);
    case 'headless':       return openHeadless(label, scriptPath);
    default:
      // Auto-detect: iTerm2 preferred, Terminal.app as fallback.
      if (isITerm2Available()) {
        return openITerm2(label, scriptPath);
      }
      return openTerminalApp(label, scriptPath);
  }
}

module.exports = { openWindow };
