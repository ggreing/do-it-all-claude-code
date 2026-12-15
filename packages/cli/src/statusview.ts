// A short, readable summary of the daemon's status view for `do-it-all-claude-code status`; `status --json` prints the
// whole view as before. Kept free of other imports so it can be tested on its own, and careful with every field,
// since a daemon of another version may answer with a different shape.

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const usd = (v: number) => `$${v < 0.01 && v > 0 ? v.toFixed(4) : v.toFixed(2)}`;

/** How long ago an ISO time was, in words ("12 min ago"). */
export function ago(iso: string | undefined, now: Date): string | undefined {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return undefined;
  const s = Math.max(0, Math.round((now.getTime() - t) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

/** The status view (GET /router/v1/status) as a few lines. */
export function summarizeStatus(view: unknown, now = new Date()): string[] {
  const v = obj(view);
  const lines: string[] = [];
  const r = v.request === null ? null : obj(v.request);
  if (!r || !str(r.id)) {
    lines.push('latest request: none yet');
  } else {
    const parts = [str(r.level), str(r.preset) && `preset ${r.preset}`, str(r.status), ago(str(r.createdAt), now)].filter(Boolean);
    lines.push(`latest request: ${parts.join(', ') || r.id}${r.leadDirect === true ? ' (the lead works on it directly)' : ''}`);
    const cost = num(v.costUsd);
    const budget = num(r.budgetUsd);
    if (cost !== undefined) {
      const flags = [v.costEstimated === true ? 'partly estimated' : '', v.costUnknown === true ? 'some costs unknown' : ''].filter(Boolean);
      lines.push(`cost: ${usd(cost)}${budget !== undefined ? ` of a ${usd(budget)} budget` : ''}${flags.length ? ` (${flags.join(', ')})` : ''}`);
    }
    const roles = Array.isArray(v.roles) ? v.roles.map(obj).filter(x => str(x.role)) : [];
    if (roles.length) {
      lines.push('team:');
      for (const x of roles) {
        const who = `${x.role}${num(x.slot) ? ` #${Number(x.slot) + 1}` : ''}`;
        const model = [str(x.model), str(x.effort)].filter(Boolean).join(' ');
        lines.push(`  ${who.padEnd(14)} ${(model || '?').padEnd(14)} ${str(x.status) ?? '?'}`);
      }
    }
  }
  const session = num(v.sessionCostUsd);
  if (session !== undefined && session > 0 && r && str(r.id)) lines.push(`this session so far: ${usd(session)}`);
  return lines;
}
