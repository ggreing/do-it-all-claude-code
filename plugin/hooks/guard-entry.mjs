#!/usr/bin/env node
// do-it-all-claude-code guard entry: the PreToolUse hook hooks.json runs before the main session's Read, Grep,
// Glob, Bash and edit calls as well as a router worker's. Dependency-free (marketplace installs have no
// node_modules, decision 55).
//
// guard.mjs is ~1,600 lines and loading it cost every one of the main session's tool calls about 15-20 ms on top
// of Node's own start, although it decides nothing for them. This front only reads the hook input and loads
// guard.mjs when it has something to do:
//   - a router subagent's call (agent_type "do-it-all-claude-code:*"): guard.mjs runGuard, fail-closed as before;
//   - input it cannot parse: guard.mjs runGuard, which denies it, as before;
//   - the main session's call while result lines wait for it in <home>/lead-notes/<session>/: guard.mjs hands
//     them over (leadNotesOutput), as before;
//   - anything else: nothing, the same empty answer runGuard gives.
// The two helpers below MUST equal routerHome and safeName in guard.mjs; guard-entry.test.ts checks the answers.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROUTER_AGENT_PREFIX = 'do-it-all-claude-code:';
const LEAD_NOTES_DIR = 'lead-notes';
const routerHome = () => process.env.DO_IT_ALL_CLAUDE_CODE_HOME || path.join(os.homedir(), '.do-it-all-claude-code');
const safeName = id => String(id).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 128);

/** Whether this input needs guard.mjs at all (see the list above). Never throws. */
export function needsGuard(raw, home = routerHome()) {
  let input;
  try { input = JSON.parse(raw); } catch { return true; }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return true;
  if (typeof input.agent_type === 'string' && input.agent_type.startsWith(ROUTER_AGENT_PREFIX)) return true;
  if (input.agent_id || typeof input.session_id !== 'string' || !input.session_id) return false;   // leadNotesOutput: nothing for these
  try { return fs.readdirSync(path.join(home, LEAD_NOTES_DIR, safeName(input.session_id))).length > 0; }
  catch { return false; }
}

/** True when this file is the process entry point, by real path (a junction or symlink spelling still runs). */
function isMain() {
  try {
    const argv1 = process.argv[1];
    if (!argv1) return false;
    const real = p => { try { return (fs.realpathSync.native || fs.realpathSync)(p); } catch { return path.resolve(p); } };
    return real(argv1) === real(fileURLToPath(import.meta.url));
  } catch { return false; }
}

if (isMain()) {
  let data = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', d => { data += d; });
  process.stdin.on('end', async () => {
    if (needsGuard(data)) {
      const { runGuard } = await import('./guard.mjs');
      runGuard(data);
    }
    process.exit(0);
  });
}
