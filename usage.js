'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getBackend } = require('./lib/backends');

// Usage cache is stored in the project root alongside other runtime files.
const USAGE_FILE = path.join(process.cwd(), 'usage-cache.json');


function parseDate(str) {
  // format '9pm (Europe/Paris)' or 'Apr 1 (Europe/Paris)'
  // assume that the timezone is the local timezone
  const re1 = /(.+)\s(\(.+\))/;
  // extract the multi parts 1:MMM dd  5:HH 6:MM 7:am|pm
  const re2 = /([a-z]{3}\s\d+)?(\sat\s)?(((\d+):?(\d+)?)(am|pm))?/i;
  const res = str.match(re1);
  let date = new Date();
  if (res && res[1]) {
    const s = res[1];
    const day_time = s.match(re2);
    const day = day_time[1];
    const hour = day_time[5];
    const minute = day_time[6];
    const am_pm = day_time[7];
    if (hour || minute) {
      let h = Number.parseInt(hour) + (am_pm=="pm"?12:0);
      let m = minute? Number.parseInt(minute): 0;
      date.setHours(h, m, 0, 0);
      // if the time ends up being before now, it means we passed a day so add one day
      if (date.getTime() < Date.now()) {
        date.setDate(date.getDate()+1);
      }
    } else {
      date.setHours(0, 0, 0, 0);
    }
    if (day) {
      const d = new Date(Date.parse(day + ' ' + date.getFullYear()));
      date.setMonth(d.getMonth());
      date.setDate(d.getDate());
    }
    return date;
  } else return null;
}

function parseUsage(raw) {
  // remove ANSI escape sequences
  let text = raw.replace(/\x1B\[1C/g, " ").replace(/\x1B\[[0-9;?]*[A-Za-z]/g, "");

  // normalize whitespace
  text = text.replace(/\r/g, " ");
  text = text.replace(/[ \t]+/g, " ");

  const percentMatches = [...text.matchAll(/(\d+)% used/g)];
  const resetMatches = [...text.matchAll(/Rese[t\s]s ([^\n]+)/g)];

  const result = {
    session: null,
    week: null,
    extra: null
  };

  if (percentMatches[0] && resetMatches[0]) {
    result.session = {
      usedPercent: Number(percentMatches[0][1]),
      reset: resetMatches[0][1].trim(),
      resetAt: parseDate(resetMatches[0][1].trim())
    };
  }

  if (percentMatches[1] && resetMatches[1]) {
    result.week = {
      usedPercent: Number(percentMatches[1][1]),
      reset: resetMatches[1][1].trim(),
      resetAt: parseDate(resetMatches[1][1].trim())
    };
  }

  if (percentMatches[2] && resetMatches[2]) {
    result.extra = {
      usedPercent: Number(percentMatches[2][1]),
      reset: resetMatches[2][1].trim(),
      resetAt: parseDate(resetMatches[2][1].trim())
    };
  }

  return result;
}

// Runs `claude /usage` inside a managed PTY, captures output,
// then parses the result and writes usage-cache.json.
// Skipped automatically when the active backend has no usage command.
function triggerUsageCheck(cb) {
  const backend = getBackend();
  if (!backend.supportsUsageCheck) {
    if (typeof cb === 'function') cb();
    return;
  }

  const outputFile = path.join(os.tmpdir(), 'claude-usage-output.txt');

  const env = { ...process.env };
  delete env.CLAUDECODE;

  const child = spawn(
    "/usr/bin/script",
    ["-q", "/dev/null", "/bin/zsh", "-i", "-c", "claude /usage"],
    {
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  let output = "";
  let finished = false;

  function finish(success) {
    if (finished) return;
    finished = true;

    try {
      child.kill("SIGTERM");
    } catch {}

    fs.writeFileSync(outputFile, output);

    if (success) {
      const parsed = parseUsage(output);
      fs.writeFileSync(USAGE_FILE, JSON.stringify(parsed, null, 2));
      console.log(outputFile, USAGE_FILE, parsed);
    }

    if (typeof cb == "function") cb();
  }

  child.on('error', (err) => {
    console.warn('[usage] Failed to spawn usage check:', err.message);
  });

  child.stdout.on("data", (data) => {
    const text = data.toString();
    output += text;

    // detect end of screen
    if (output.includes("Extra[1Cusage")) {
      console.log("Found 'Extra usage'");
      finish(true);
    } else if (output.includes("Failed to load usage data")) {
      console.log("Fail to load the usage data");
      finish(false);
    }
  });

  child.stderr.on("data", (data) => {
    output += data.toString();
  });

  // safety timeout (avoid hanging forever)
  setTimeout(() => {
    finish(false);
  }, 10_000);
}

// Returns the last cached usage result, or null if never checked.
function getCachedUsage() {
  if (!fs.existsSync(USAGE_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

// Returns true if usage exceeds the configured threshold.
function isOverCapacityThreshold() {
  const maxPercent = parseInt(process.env.MAX_USAGE_PERCENT || '80', 10);
  const usage = getCachedUsage();
  if (!usage) return false;

  // Ignore stale checks older than USAGE_CHECK_INTERVAL_MS.
  const checkIntervalMs = parseInt(process.env.USAGE_CHECK_INTERVAL_MS || '1800000', 10);
  const age = Date.now() - new Date(usage.session.resetAt).getTime();
  if (age > checkIntervalMs * 2) return false;

  return usage.session.usedPercent >= maxPercent;
}

// Returns the reset time from cached usage, or null.
function getResetAt() {
  const usage = getCachedUsage();
  return usage?.session.resetAt ? new Date(usage.session.resetAt) : null;
}

module.exports = { triggerUsageCheck, getCachedUsage, isOverCapacityThreshold, getResetAt };
