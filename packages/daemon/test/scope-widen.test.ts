// Decision 236 (sympy-17630): a hard (bug) request handled by a single source-fixing coder has its write scope
// widened to the whole repository, so a [scope:] the lead set to the symptom file does not shut the coder out of
// the real cause. A multi-coder team (parallel writers) keeps its scopes, so concurrent writers stay disjoint.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRepo, postHook, rmrf, rows, startTestDaemon, TEAM_L1_PRESETS, type HookInput, type TestDaemon } from './helpers.ts';

type Out = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };

/** Dispatch a coder, self-correcting the model/effort to the cell the router expects (read from the deny reason). */
async function dispatchCoder(d: TestDaemon, sid: string, cwd: string, tag: string, scopeGlob: string): Promise<Out> {
  const callInput = (model: string, effort: string): HookInput => ({
    session_id: sid, cwd, hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: `tu_${tag}_${model}_${effort}`,
    tool_input: { subagent_type: 'do-it-all-claude-code:coder', prompt: `[subtask:${tag}]\n[scope: ${scopeGlob}]\nfix the bug`, model, effort },
  });
  let r = (await postHook(d.port, callInput('haiku', 'low'))).body as Out;
  const reason = r.hookSpecificOutput?.permissionDecisionReason ?? '';
  const m = /model="([^"]+)", effort="([^"]+)"/.exec(reason);
  if (m) r = (await postHook(d.port, callInput(m[1]!, m[2]!))).body as Out;
  return r;
}

const scopeOf = (d: TestDaemon, tag: string) => {
  const [s] = rows(d, 'SELECT write_scope, unscoped FROM subtasks WHERE id = ?', tag);
  return s ? { writeScope: JSON.parse(String(s.write_scope)) as string[], unscoped: s.unscoped === 1 } : undefined;
};

async function open(d: TestDaemon, sid: string, cwd: string, prompt: string): Promise<void> {
  const r = await postHook(d.port, { session_id: sid, cwd, hook_event_name: 'UserPromptSubmit', prompt });
  assert.equal(r.status, 200, r.text);
}

test('decision 236: a hard bug with a single source coder is widened from the symptom file to the whole repo', async () => {
  const repo = makeRepo({ 'src/a.ts': 'a\n' });
  // a delegating one-coder L1 team; no test command here, so a source coder starts at its "unchecked" cell
  const d = await startTestDaemon({ presets: TEAM_L1_PRESETS, verify: { resolveCommands: async () => [] } });
  try {
    const sid = 'widen';
    await open(d, sid, repo, 'The matrix block code crashes with an unexpected exception; please fix it.');
    const req = d.ledger.latestRequest(sid)!;
    assert.equal(req.level, 'L1', `expected an L1 one-coder team, got ${req.level}`);
    assert.equal(req.triage.difficulty, 'hard', `expected the hard floor, got ${String(req.triage.difficulty)}`);
    assert.equal(req.team.roles.find(r => r.role === 'coder')?.count, 1, 'the one-coder team');

    const out = await dispatchCoder(d, sid, repo, 'A', 'src/a.ts');   // the lead's symptom-file scope
    assert.deepEqual(out, {}, `the dispatch was not accepted: ${JSON.stringify(out)}`);
    assert.deepEqual(scopeOf(d, 'A'), { writeScope: ['**'], unscoped: true }, 'the solo bug coder is widened to the repo');
  } finally { await d.close(); rmrf(d.home); rmrf(repo); }
});

test('decision 236: parallel writers (a multi-coder team) keep their scopes; neither is widened', async () => {
  const repo = makeRepo({ 'src/a.ts': 'a\n', 'src/b.ts': 'b\n' });
  // default presets: a lead-direct L1 bug escalates to the L2 team (coder x2) on the first coder call, so the lead
  // may run parallel writers — their scopes must stay disjoint (decision 178) and neither is widened.
  const d = await startTestDaemon({ verify: { resolveCommands: async () => [] } });
  try {
    const sid = 'parallel';
    await open(d, sid, repo, 'The validation crashes unexpectedly across several modules; fix it in src/a.ts and src/b.ts.');
    assert.equal(d.ledger.latestRequest(sid)!.triage.difficulty, 'hard');

    const a = await dispatchCoder(d, sid, repo, 'A', 'src/a.ts');
    assert.deepEqual(a, {}, `A not accepted: ${JSON.stringify(a)}`);
    assert.equal(d.ledger.latestRequest(sid)!.team.roles.find(r => r.role === 'coder')?.count, 2, 'escalated to the two-coder team');
    const b = await dispatchCoder(d, sid, repo, 'B', 'src/b.ts');
    assert.deepEqual(b, {}, `B not accepted (a widened A would overlap and refuse B): ${JSON.stringify(b)}`);
    assert.deepEqual(scopeOf(d, 'A'), { writeScope: ['src/a.ts'], unscoped: false }, 'A keeps its scope');
    assert.deepEqual(scopeOf(d, 'B'), { writeScope: ['src/b.ts'], unscoped: false }, 'B keeps its scope');
  } finally { await d.close(); rmrf(d.home); rmrf(repo); }
});
