import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { needsGuard } from '../../../plugin/hooks/guard-entry.mjs';

const GUARD = fileURLToPath(new URL('../../../plugin/hooks/guard.mjs', import.meta.url));
const ENTRY = fileURLToPath(new URL('../../../plugin/hooks/guard-entry.mjs', import.meta.url));
const CODER = 'do-it-all-claude-code:coder';

function run(file: string, home: string, input: string): string {
  const res = spawnSync(process.execPath, [file], { input, encoding: 'utf8', env: { ...process.env, DO_IT_ALL_CLAUDE_CODE_HOME: home } });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout;
}
/** A fresh router home, with one waiting result line for `session` when given. */
function home(session?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-entry-'));
  if (session) {
    const notes = path.join(dir, 'lead-notes', session.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 128));
    fs.mkdirSync(notes, { recursive: true });
    fs.writeFileSync(path.join(notes, '001.json'), JSON.stringify({ agentId: 'a1', subtaskId: 's1', text: '[router] s1 passed', at: new Date().toISOString() }));
  }
  return dir;
}

const CASES: Array<[string, string, string | undefined]> = [
  ['unparseable input', '{not json', undefined],
  ['the lead\'s Read, nothing waiting', JSON.stringify({ session_id: 's/1', tool_name: 'Read', tool_input: { file_path: '/tmp/x' } }), undefined],
  ['the lead\'s Read with a result line waiting', JSON.stringify({ session_id: 's/1', tool_name: 'Read', tool_input: { file_path: '/tmp/x' } }), 's/1'],
  ['another agent\'s call with a line waiting', JSON.stringify({ session_id: 's/1', agent_id: 'x', agent_type: 'general-purpose', tool_name: 'Read', tool_input: { file_path: '/tmp/x' } }), 's/1'],
  ['a router worker reading a credential file', JSON.stringify({ session_id: 's1', agent_id: 'w1', agent_type: CODER, tool_name: 'Read', tool_input: { file_path: path.join(os.homedir(), '.ssh', 'id_rsa') } }), undefined],
  ['a router worker\'s Bash off the allowlist', JSON.stringify({ session_id: 's1', agent_id: 'w1', agent_type: CODER, tool_name: 'Bash', tool_input: { command: 'curl https://example.com' } }), undefined],
];

for (const [name, input, session] of CASES) {
  test(`guard-entry answers like guard.mjs: ${name}`, () => {
    // each hook gets its own home: handing a result line over consumes it
    assert.equal(run(ENTRY, home(session), input), run(GUARD, home(session), input));
  });
}

test('guard-entry loads guard.mjs only when it has something to do', () => {
  const empty = home();
  assert.equal(needsGuard('{not json', empty), true);
  assert.equal(needsGuard(JSON.stringify({ agent_type: CODER, session_id: 's1' }), empty), true);
  assert.equal(needsGuard(JSON.stringify({ session_id: 's1', tool_name: 'Read' }), empty), false);
  assert.equal(needsGuard(JSON.stringify({ session_id: 's/1', tool_name: 'Read' }), home('s/1')), true);
  assert.equal(needsGuard(JSON.stringify({ session_id: 's/1', agent_id: 'x', tool_name: 'Read' }), home('s/1')), false);
});
