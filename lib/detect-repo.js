'use strict';

const fs = require('fs');
const path = require('path');

// Reads .git/config from cwd and extracts the remote.origin.url,
// converting it to owner/repo format. Returns null if not found.
// Supports both HTTPS and SSH remote URLs:
//   https://github.com/owner/repo.git  →  owner/repo
//   git@github.com:owner/repo.git      →  owner/repo
function detectRepo() {
  const gitConfig = path.join(process.cwd(), '.git', 'config');
  if (!fs.existsSync(gitConfig)) return null;

  const content = fs.readFileSync(gitConfig, 'utf8');

  const match = content.match(/url\s*=\s*(.+)/);
  if (!match) return null;

  const url = match[1].trim();

  // HTTPS: https://github.com/owner/repo.git or https://github.com/owner/repo
  const https = url.match(/https?:\/\/[^/]+\/([^/]+\/[^/]+?)(?:\.git)?$/);
  if (https) return https[1];

  // SSH: git@github.com:owner/repo.git or git@github.com:owner/repo
  const ssh = url.match(/@[^:]+:([^/]+\/[^/]+?)(?:\.git)?$/);
  if (ssh) return ssh[1];

  return null;
}

module.exports = { detectRepo };
