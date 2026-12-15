// doctor checks that read Claude Code's own settings files. Kept free of workspace imports so they can be tested on
// their own; doctor passes the files in.
import fs from 'node:fs';
import path from 'node:path';
import type { Check } from './doctor.ts';

/** The plugin's name in Claude Code (core ROUTER_PLUGIN_NAME). */
const PLUGIN = 'do-it-all-claude-code';

export interface SettingsFile { file: string; json: unknown }

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});

/**
 * Reads the Claude Code settings that apply in a project: the user's, then the project's shared and local files.
 * A file that is missing or not JSON is left out (other checks report a broken file).
 */
export function readClaudeSettings(userSettings: string, projectDir: string): SettingsFile[] {
  const out: SettingsFile[] = [];
  for (const file of [userSettings, path.join(projectDir, '.claude', 'settings.json'), path.join(projectDir, '.claude', 'settings.local.json')]) {
    try { out.push({ file, json: JSON.parse(fs.readFileSync(file, 'utf8')) }); } catch { /* missing or not JSON */ }
  }
  return out;
}

/**
 * The plugin enabled from two marketplaces at once (for example the GitHub marketplace and the router home's local
 * one): every hook then runs twice for each event.
 */
export function duplicatePluginCheck(files: readonly SettingsFile[]): Check | null {
  const on = new Map<string, string>();
  for (const f of files) {
    for (const [k, v] of Object.entries(obj(obj(f.json).enabledPlugins))) {
      if (!k.startsWith(`${PLUGIN}@`)) continue;
      if (v === true) on.set(k, f.file); else on.delete(k);   // a later file can turn one off
    }
  }
  if (on.size < 2) return null;
  const ids = [...on.keys()];
  return {
    name: 'plugin installed twice', ok: false, blocking: false,
    detail: `${ids.join(' and ')} are all enabled, so every hook runs more than once. Keep one and remove the others with \`claude plugin uninstall <name>\` (or turn them off in /plugin)`,
  };
}

/**
 * Do the settings let a worker's build and test commands run without asking? The guard never approves Bash, so
 * without an allow rule Claude Code asks the user for each command a worker runs. Rules given on the command line
 * (--allowedTools) are not visible here, so this is a heads-up, never a failure.
 */
export function workerPermissionsCheck(files: readonly SettingsFile[]): Check {
  const rules: string[] = [];
  for (const f of files) {
    const allow = obj(obj(f.json).permissions).allow;
    if (Array.isArray(allow)) for (const r of allow) if (typeof r === 'string' && /^Bash(\(|$)/.test(r)) rules.push(r);
  }
  if (rules.length) {
    const shown = rules.slice(0, 3).join(', ') + (rules.length > 3 ? `, and ${rules.length - 3} more` : '');
    return { name: 'worker Bash permissions', ok: true, blocking: false, detail: `allowed without asking: ${shown}` };
  }
  return {
    name: 'worker Bash permissions', ok: false, blocking: false,
    detail: 'no Bash allow rule in your Claude Code settings, so you are asked before each build or test command a worker runs. '
      + 'Add the commands your project uses to "permissions.allow" (for example "Bash(npm test)", "Bash(npm run *)"), '
      + 'or start Claude Code with --allowedTools (README: Workers and permissions). The guard still refuses anything off its own list.',
  };
}
