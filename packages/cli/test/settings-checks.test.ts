import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { duplicatePluginCheck, readClaudeSettings, workerPermissionsCheck } from '../src/settingschecks.ts';

test('duplicatePluginCheck: the plugin enabled from two marketplaces is named; one, or one turned off later, is fine', () => {
  const both = duplicatePluginCheck([{ file: 'user', json: { enabledPlugins: { 'do-it-all-claude-code@do-it-all': true, 'do-it-all-claude-code@do-it-all-local': true, 'other@x': true } } }]);
  assert.ok(both && !both.ok && !both.blocking);
  assert.match(both.detail, /do-it-all-claude-code@do-it-all and do-it-all-claude-code@do-it-all-local/);
  assert.equal(duplicatePluginCheck([{ file: 'user', json: { enabledPlugins: { 'do-it-all-claude-code@do-it-all': true } } }]), null);
  assert.equal(duplicatePluginCheck([
    { file: 'user', json: { enabledPlugins: { 'do-it-all-claude-code@do-it-all': true, 'do-it-all-claude-code@do-it-all-local': true } } },
    { file: 'project', json: { enabledPlugins: { 'do-it-all-claude-code@do-it-all-local': false } } },
  ]), null);
  assert.equal(duplicatePluginCheck([{ file: 'user', json: 'not an object' }]), null);
});

test('workerPermissionsCheck: a warning with the rule to add when no Bash allow rule is set, ok when one is', () => {
  const none = workerPermissionsCheck([{ file: 'user', json: { permissions: { allow: ['Read', 'Edit(src/**)'] } } }]);
  assert.equal(none.ok, false);
  assert.equal(none.blocking, false);
  assert.match(none.detail, /"Bash\(npm test\)"/);
  const some = workerPermissionsCheck([{ file: 'user', json: {} }, { file: 'local', json: { permissions: { allow: ['Bash(npm test)', 'Bash(npm run *)'] } } }]);
  assert.equal(some.ok, true);
  assert.match(some.detail, /Bash\(npm test\), Bash\(npm run \*\)/);
});

test('readClaudeSettings: the user file and the project files that exist and parse', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dia-settings-'));
  try {
    fs.mkdirSync(path.join(dir, 'proj', '.claude'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'user.json'), '{"a":1}');
    fs.writeFileSync(path.join(dir, 'proj', '.claude', 'settings.json'), 'not json');
    fs.writeFileSync(path.join(dir, 'proj', '.claude', 'settings.local.json'), '{"b":2}');
    const got = readClaudeSettings(path.join(dir, 'user.json'), path.join(dir, 'proj'));
    assert.deepEqual(got.map(f => f.json), [{ a: 1 }, { b: 2 }]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
