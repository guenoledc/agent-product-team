'use strict';

const claude = require('./claude');
const copilot = require('./copilot');

const backends = { claude, copilot };

// Returns the backend module for the configured AGENT_CLI (default: 'claude').
function getBackend() {
  const key = (process.env.AGENT_CLI || 'claude').toLowerCase();
  const backend = backends[key];
  if (!backend) {
    throw new Error(`Unknown AGENT_CLI="${key}". Supported values: ${Object.keys(backends).join(', ')}`);
  }
  return backend;
}

module.exports = { getBackend };
