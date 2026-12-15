import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs } from '../src/args.ts';
import { summarizeStatus } from '../src/statusview.ts';

test('parseArgs: --name=value, -y, and a value-less flag that does not swallow the next word', () => {
  assert.deepEqual(parseArgs(['setup', '--mode=api', '-y']), { cmd: 'setup', flags: { mode: 'api', yes: true }, positional: [], unknown: [], errors: [] });
  assert.deepEqual(parseArgs(['policy', '--yes', 'accept']).positional, ['accept']);
  assert.deepEqual(parseArgs(['data', 'export', '--out', 'x.jsonl', '--since=2026-01-01']).flags, { out: 'x.jsonl', since: '2026-01-01' });
  assert.deepEqual(parseArgs(['init', '--budget-L1', '5']).flags, { 'budget-L1': '5' });
});

test('parseArgs: unknown options are reported, a missing value is an error, -- ends the options', () => {
  const p = parseArgs(['setup', '--mod', 'api', '-q']);
  assert.deepEqual(p.unknown, ['--mod', '-q']);
  assert.deepEqual(p.positional, ['api']);
  assert.deepEqual(parseArgs(['setup', '--mode']).errors, ['--mode needs a value']);
  assert.deepEqual(parseArgs(['setup', '--mode=']).errors, ['--mode needs a value']);
  assert.deepEqual(parseArgs(['setup', '--yes=no']).errors, ['--yes takes no value']);
  assert.deepEqual(parseArgs(['policy', 'show', '--', '--literal']).positional, ['show', '--literal']);
});

test('parseArgs: the command word, and --version/--help in its place', () => {
  assert.equal(parseArgs([]).cmd, undefined);
  assert.equal(parseArgs(['--version']).cmd, '--version');
  assert.equal(parseArgs(['-h']).cmd, '-h');
  assert.equal(parseArgs(['--yes']).cmd, undefined);
  assert.equal(parseArgs(['status', '--help']).flags.help, true);
});

test('summarizeStatus: the latest request, its cost against the budget and the team, in a few lines', () => {
  const now = new Date('2026-12-15T10:00:00Z');
  const lines = summarizeStatus({
    request: { id: 'r1', level: 'L2', preset: 'default', status: 'open', createdAt: '2026-12-15T09:48:00Z', budgetUsd: 2, leadDirect: false },
    roles: [{ role: 'coder', slot: 0, model: 'sonnet', effort: 'medium', status: 'running' }, { role: 'reviewer', slot: 1, model: 'opus', effort: 'high', status: 'idle' }],
    costUsd: 0.4321, costEstimated: true, costUnknown: false, sessionCostUsd: 1.5,
  }, now);
  assert.equal(lines[0], 'latest request: L2, preset default, open, 12 min ago');
  assert.equal(lines[1], 'cost: $0.43 of a $2.00 budget (partly estimated)');
  assert.match(lines[3]!, /^ {2}coder +sonnet medium +running$/);
  assert.match(lines[4]!, /^ {2}reviewer #2 +opus high +idle$/);
  assert.equal(lines.at(-1), 'this session so far: $1.50');
});

test('summarizeStatus: no request yet, and a shape it does not know, do not throw', () => {
  assert.deepEqual(summarizeStatus({ request: null, roles: [] }), ['latest request: none yet']);
  assert.deepEqual(summarizeStatus('nonsense'), ['latest request: none yet']);
  assert.deepEqual(summarizeStatus({ request: { id: 'r', roles: 'x' }, roles: [{}] }), ['latest request: r']);
});
