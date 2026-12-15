// `doctor`: environment checks that decide whether routing can work (spec 5.4, decision 30-35).
import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GENERATED_STAMP, GRID, ROLE_NAMES, WINDOWS_TERMINAL_HINT, classicWindowsConsole, expectedRole, paths, pluginRoleProblems, readText, resolveHomeApp, resolveLayout, routerHome, templateHash, type LayoutMode } from '@do-it-all-claude-code/core';
import { keyStatus, noProxyCovers, shownProxyUrl, splitNoProxy, upstreamProxy, type VaultErrorCode } from '@do-it-all-claude-code/proxy';
import { HINT_HEADERS_ENV, claudeCodeProxy, isRouterHelper, proxyBaseUrl, staleHelpers, uncoveredNoProxy } from './apimode.ts';
import { SettingsParseError, backupCredentials, backupFile, defaultClaudeSettings, promptStorageSummary, readConfig, readJsonFile, type CliConfig } from './setup.ts';
import { daemonIdentity, daemonRequest, otherOnPort } from './daemonctl.ts';
import { portOwner } from './portowner.ts';
import { proxyHolder, type ProxyHolder } from './proxyholder.ts';
import { RENEW_WITHIN_DAYS, WARN_WITHIN_DAYS, bundleSources, bundleStatus, certInfo, certProblems, pairMatches, pemFingerprints, tlsPaths } from './localtls.ts';
import { proxyHealth, readSuperviseStatus, type ProxyHealth, type SuperviseStatus } from './supervise.ts';
import type { StatusView } from '@do-it-all-claude-code/daemon';
import { autoReleaseSummary, configuredAutoRelease, routingChecks } from './routing.ts';
import { loadGuard, policyCheck, projectFolderCheck } from './policy.ts';
import { legacyHomeCheck } from './migrate.ts';
import { updateCheckLine } from './update.ts';
import { duplicatePluginCheck, readClaudeSettings, workerPermissionsCheck } from './settingschecks.ts';

export interface Check { name: string; ok: boolean; detail: string; blocking: boolean }

/** The oldest Node the router runs on: node:sqlite and the built-in proxy support the egress code needs. setup, doctor and the published package's engines field (scripts/build-npm.mjs) all use 24.5. */
export const MIN_NODE = [24, 5, 0] as const;
/** The hooks (relay, guard) run under whatever Node Claude Code starts; they use neither node:sqlite nor the proxy, so 24 is enough. */
export const MIN_HOOK_NODE = [24, 0, 0] as const;
export const MIN_CLAUDE = [2, 1, 325] as const;   // decision 186: the team office (plugin/office, OFFICE_MIN_CLAUDE) needs 2.1.325 (earlier floors: per-call effort 2.1.292, hook onFailure 2.1.295)

export function versionAtLeast(v: string, min: readonly number[]): boolean {
  const m = v.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return false;
  const n = [Number(m[1]), Number(m[2]), Number(m[3])];
  for (let i = 0; i < 3; i++) if (n[i] !== min[i]) return n[i]! > min[i]!;
  return true;
}

/**
 * The installed Claude Code version string ("" when it is not found), so init and doctor read it the same way.
 * On Windows an npm-installed `claude` is a .cmd shim, which execFile cannot start without a shell (review #8);
 * the command line is fixed (no user input), so shell:true is safe here.
 */
export function installedClaudeVersion(): string {
  try {
    const o = { encoding: 'utf8' as const, timeout: 20000, windowsHide: true };
    return (process.platform === 'win32' ? execSync('claude --version', o) : execFileSync('claude', ['--version'], o)).trim();
  } catch { return ''; }   // not installed
}

/** Settings that silently disable the ladder or the plugin's hooks. Pure: takes env for testing. */
export function ladderBreakers(env: NodeJS.ProcessEnv): Check[] {
  const out: Check[] = [];
  if (env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE) out.push({ name: 'CLAUDE_CODE_SUBAGENT_MODEL_FORCE', ok: false, blocking: true,
    detail: 'forces one model for every subagent: per-call model selection (the ladder) cannot work' });
  if (env.CLAUDE_CODE_EFFORT_LEVEL) out.push({ name: 'CLAUDE_CODE_EFFORT_LEVEL', ok: false, blocking: true,
    detail: 'overrides per-call effort for every subagent' });
  if (env.ANTHROPIC_API_KEY) out.push({ name: 'ANTHROPIC_API_KEY in environment', ok: false, blocking: false,
    detail: 'keys belong in the OS keychain only (decision 33); this variable is visible to every process you start' });
  return out;
}

/**
 * Decision 225: the grid cells whose cost coefficient is estimated, not Phase-0 measured. Informational
 * (non-blocking): a request that runs on one of these is priced from an estimate until the bench measures it.
 */
export function estimatedCellsCheck(): Check {
  const est = GRID.filter(c => c.estimated).map(c => c.id);
  return {
    name: 'ladder cost coefficients', ok: true, blocking: false,
    detail: `${GRID.length - est.length} of ${GRID.length} cells measured (s1..s6); ${est.length} estimated: ${est.join(', ')}. Estimated cells are priced from list price x an effort multiplier until the bench measures them (subscription mode).`,
  };
}

/** Windows: Git Bash is required (decision 102); Claude Code's Bash tool and the router's verify use it. */
export function findGitBash(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.CLAUDE_CODE_GIT_BASH_PATH && fs.existsSync(env.CLAUDE_CODE_GIT_BASH_PATH)) return env.CLAUDE_CODE_GIT_BASH_PATH;
  for (const base of [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')])
    if (base && fs.existsSync(path.join(base, 'Git', 'bin', 'bash.exe'))) return path.join(base, 'Git', 'bin', 'bash.exe');
  try {
    const found = execFileSync('where', ['bash'], { encoding: 'utf8', timeout: 5000, windowsHide: true }).split(/\r?\n/).map(x => x.trim()).filter(Boolean);
    return found.find(x => !/[\/]Windows[\/]System32[\/]bash\.exe$/i.test(x)) ?? null;   // System32\bash.exe is WSL, not Git Bash
  } catch { return null; }
}

/** Environment problems that make hooks or the daemon misbehave (env audit #4, #7, #8, #13). Pure enough to test. */
export function environmentChecks(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, execPath = process.execPath): Check[] {
  const out: Check[] = [];
  if (platform === 'win32') {
    const bash = findGitBash(env);
    out.push({ name: 'git bash (Windows)', ok: !!bash, blocking: true,
      detail: bash ?? 'not found: install Git for Windows or set CLAUDE_CODE_GIT_BASH_PATH (Windows without Git Bash is not supported)' });
  }
  if (/[\\/](\.?nvm|nvm4w|fnm|\.volta|\.asdf|\.nodenv|n[\\/]versions)[\\/]/i.test(execPath)) out.push({ name: 'node from a version manager', ok: false, blocking: false,
    detail: `${execPath}: hooks run \`node\` from the PATH Claude Code sees. A desktop app or IDE started outside your shell may not have it, and then every hook fails (the guard blocks tool calls). Make node available system-wide or start Claude Code from this shell.` });
  const rh = env.DO_IT_ALL_CLAUDE_CODE_HOME;
  if (rh && !path.isAbsolute(rh)) out.push({ name: 'DO_IT_ALL_CLAUDE_CODE_HOME', ok: false, blocking: false, detail: `relative value "${rh}" is ignored; using ${routerHome()}` });
  // decision 161: the previous release's variable is read only to find the folder init moves
  if (env.AGENTIC_ROUTER_HOME && !rh) out.push({ name: 'AGENTIC_ROUTER_HOME', ok: false, blocking: false, detail: `no longer read (the product was renamed): the router uses ${routerHome()}; set DO_IT_ALL_CLAUDE_CODE_HOME to keep a folder of your own` });
  if (env.CLAUDE_CONFIG_DIR) out.push({ name: 'CLAUDE_CONFIG_DIR', ok: path.isAbsolute(env.CLAUDE_CONFIG_DIR), blocking: false,
    detail: path.isAbsolute(env.CLAUDE_CONFIG_DIR) ? `status line goes to ${path.join(env.CLAUDE_CONFIG_DIR, 'settings.json')}; the guard protects this folder` : 'not an absolute path: ignored' });
  // NODE_USE_ENV_PROXY gives Node's global agent the environment's proxy: then the hooks' and this CLI's calls to
  // the daemon on 127.0.0.1 (daemon token included) go to http_proxy unless NO_PROXY names loopback
  const envProxy = env.NODE_USE_ENV_PROXY === '1' || /(^|\s)--use-env-proxy(\s|$)/.test(env.NODE_OPTIONS ?? '');
  const httpProxy = env.http_proxy?.trim() || env.HTTP_PROXY?.trim();
  if (envProxy && httpProxy && !noProxyCovers(splitNoProxy(env.no_proxy ?? env.NO_PROXY), '127.0.0.1')) {
    out.push({ name: 'NODE_USE_ENV_PROXY', ok: false, blocking: false,
      detail: `Node sends plain-http requests through ${shownProxyUrl(httpProxy)}, so the plugin's hooks and the CLI could not reach the daemon on 127.0.0.1: add 127.0.0.1,localhost to NO_PROXY` });
  }
  return out;
}

/** Who besides the user can read the router home (prompts, token). Windows: icacls; POSIX: mode bits. */
export function homeAccessCheck(home = routerHome(), platform: NodeJS.Platform = process.platform): Check | null {
  if (!fs.existsSync(home)) return null;
  try {
    if (platform === 'win32') {
      const user = os.userInfo().username.toLowerCase();
      const out = execFileSync('icacls', [home], { encoding: 'utf8', timeout: 10000, windowsHide: true });
      // icacls prints "<path> DOMAIN\Name:(OI)(CI)(F)" on the first line, then "<indent>NT AUTHORITY\SYSTEM:(F)" ...
      const principals = out.split(/\r?\n/)
        .map((line, n) => (n === 0 && line.toLowerCase().startsWith(home.toLowerCase()) ? line.slice(home.length) : line).trim())
        .map(line => line.match(/^(.+?):\(/)?.[1]?.trim().toLowerCase())
        .filter((x): x is string => !!x);
      const others = principals.filter(p => !/(^|\\)(system|administrators|creator owner)$/.test(p) && !p.endsWith('\\' + user) && p !== user);
      return { name: 'router home access', ok: others.length === 0, blocking: false,
        detail: others.length ? `${home} is also accessible to: ${[...new Set(others)].join(', ')} (they could read prompts and the local token)` : 'only you (and SYSTEM/Administrators)' };
    }
    const mode = fs.statSync(home).mode & 0o777;
    return { name: 'router home access', ok: (mode & 0o077) === 0, blocking: false,
      detail: (mode & 0o077) === 0 ? 'mode 0700' : `mode 0${mode.toString(8)}: other users can read prompts; run do-it-all-claude-code setup to fix` };
  } catch { return { name: 'router home access', ok: false, blocking: false, detail: 'could not read the permissions' }; }
}

export interface HookClient { sessionId?: string; node?: string; nodeVersion?: string; routerHome?: string; port?: number; seenAt?: string }

/**
 * Compares what the hooks inside Claude Code reported at SessionStart (decision 97) with this CLI's
 * view: a different router home or port means hook events never reach this daemon (env audit #7).
 */
export function compareHookClient(c: HookClient, home: string, port: number): Check {
  const norm = (p: string) => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
  const problems: string[] = [];
  if (c.routerHome && norm(c.routerHome) !== norm(home)) problems.push(`hooks use router home ${c.routerHome}, the CLI uses ${home} (set the same DO_IT_ALL_CLAUDE_CODE_HOME for both, or neither)`);
  if (c.port && c.port !== port) problems.push(`hooks use port ${c.port}, the daemon listens on ${port}`);
  if (c.nodeVersion && !versionAtLeast(c.nodeVersion, MIN_HOOK_NODE)) problems.push(`hooks run node ${c.nodeVersion} (${c.node ?? '?'}); need >= ${MIN_HOOK_NODE[0]}`);
  return { name: 'hooks seen from Claude Code', ok: problems.length === 0, blocking: false,
    detail: problems.join('; ') || `last session ${c.seenAt ?? '?'}: node ${c.nodeVersion ?? '?'}, same home and port` };
}

type DaemonStatus = { clients?: HookClient[]; routing?: StatusView['routing'] };

async function daemonStatus(port: number): Promise<DaemonStatus | null> {
  try {
    const token = fs.readFileSync(paths.token(), 'utf8').trim();
    // decision 156: sealed, so the token is not sent to whatever holds the port
    const r = await daemonRequest(port, 'GET', '/router/v1/status', { token, timeoutMs: 1500 });
    if (!r || r.status !== 200) return null;
    return JSON.parse(r.body) as DaemonStatus;
  } catch { return null; }
}

function hookClientCheck(st: DaemonStatus, port: number): Check {
  const clients = st.clients ?? [];
  if (!clients.length) return { name: 'hooks seen from Claude Code', ok: true, blocking: false, detail: 'no Claude Code session has reported yet (start one with the plugin loaded)' };
  return compareHookClient(clients[0]!, routerHome(), port);
}

/** Hint headers (x-claude-code-prompt-id, request-class) reach a custom base URL from 2.1.273 (decision 130). */
export const MIN_CLAUDE_API = [2, 1, 273] as const;

export interface ApiCheckInput {
  cfg: CliConfig;
  env: NodeJS.ProcessEnv;
  claudeVersion: string;
  settingsFile: string;
  projectDir: string;
  keyStatus(): Promise<'present' | VaultErrorCode>;
  proxyHealth(port: number): Promise<ProxyHealth | null>;
  supervise: SuperviseStatus | null;
  /** Tests: the clock for the certificate dates, and the port-owner lookup. */
  now?: () => Date;
  proxyHolder?: (port: number) => Promise<ProxyHolder>;
}

/**
 * Decision 157: local TLS in proxy mode. On: the certificate (dates, names, a key that matches, the leaf shape), what
 * Claude Code trusts, and the bundle. Decision 158: the settings value of NODE_EXTRA_CA_CERTS replaces the launch
 * environment's, so the settings value must hold the router's certificate; a launch value that is not the bundle is
 * a warning (works today; would fail closed, with a TLS error, if a later Claude Code let the launch value win).
 * Off: why, as a warning.
 */
export function localTlsChecks(cfg: CliConfig, settingsEnv: Record<string, unknown>, env: NodeJS.ProcessEnv, now = new Date()): Check[] {
  if (cfg.proxy?.tls !== true) {
    return [{ name: 'local TLS', ok: false, blocking: false, detail: `off: ${cfg.localTls?.off ?? 'not set up (run do-it-all-claude-code mode api)'}; the helper still checks the proxy before it gives out the token` }];
  }
  const p = tlsPaths();
  let pem = '';
  let key = '';
  try { pem = fs.readFileSync(p.cert, 'utf8'); } catch { /* below */ }
  try { key = fs.readFileSync(p.key, 'utf8'); } catch { /* below */ }
  const info = pem ? certInfo(pem) : null;
  const { problems, daysLeft } = certProblems(info, now);
  if (!key) problems.push('its key is missing');
  else if (info && !pairMatches(pem, key)) problems.push('its key does not match it');
  const out: Check[] = [];
  if (problems.length) out.push({ name: 'local TLS', ok: false, blocking: true, detail: `${p.cert}: ${problems.join('; ')}. Run do-it-all-claude-code mode api (it makes a new pair)` });
  else if (info!.ca) out.push({ name: 'local TLS', ok: false, blocking: false, detail: `${p.cert} is a CA certificate (the older shape, whose key could make certificates Claude Code would accept for any name): it is remade as a leaf at the next do-it-all-claude-code start or mode api` });
  else out.push({ name: 'local TLS', ok: daysLeft > WARN_WITHIN_DAYS, blocking: false,
    detail: `on: certificate for 127.0.0.1 and localhost, valid until ${info!.notAfter.toISOString().slice(0, 10)} (${daysLeft} days)${daysLeft <= RENEW_WITHIN_DAYS ? '; renewed at the next do-it-all-claude-code start or mode api (restart Claude Code sessions after it)' : daysLeft <= WARN_WITHIN_DAYS ? `; renewed when ${RENEW_WITHIN_DAYS} days are left` : ''}` });
  if (!info) return out;
  const holds = (file: string) => { try { return pemFingerprints(fs.readFileSync(file, 'utf8')).includes(info.fingerprint); } catch { return false; } };
  const shell = env.NODE_EXTRA_CA_CERTS?.trim();
  const set = typeof settingsEnv.NODE_EXTRA_CA_CERTS === 'string' ? (settingsEnv.NODE_EXTRA_CA_CERTS as string).trim() : '';
  // what Claude Code uses: the settings value (it replaces the launch one)
  out.push(set && holds(set)
    ? { name: 'local TLS trust', ok: true, blocking: false, detail: `NODE_EXTRA_CA_CERTS in Claude Code's settings (${set}) holds the router's certificate` }
    : { name: 'local TLS trust', ok: false, blocking: true, detail: `NODE_EXTRA_CA_CERTS in Claude Code's settings ${set ? `(${set}) does not hold` : 'does not name'} the router's certificate: requests to the proxy fail. Run do-it-all-claude-code mode api` });
  // the bundle against its sources (review L5): a source that changed or cannot be read is reported; mode api rebuilds
  const sources = bundleSources(cfg.localTls?.bundleFrom);
  const usesBundle = !!set && path.resolve(set) === path.resolve(p.bundle);
  if (usesBundle) {
    const b = bundleStatus(routerHome(), sources);
    if (b.unreadable.length) out.push({ name: 'local TLS bundle', ok: false, blocking: false, detail: `${b.unreadable.join(', ')} (combined into ${p.bundle}) cannot be read, so its certificates are not trusted now. Fix it, then run do-it-all-claude-code mode api` });
    else if (!b.current) out.push({ name: 'local TLS bundle', ok: false, blocking: false, detail: `${p.bundle} is out of date: ${sources.length ? `${sources.join(', ')} changed since it was written` : 'its sources are not recorded'}. Run do-it-all-claude-code mode api (it rebuilds it)` });
  }
  // a launch value: today the settings value wins; if a later Claude Code let the launch value win, TLS would fail closed
  const inBundle = (f: string) => sources.some(s => path.resolve(s) === path.resolve(f));
  if (shell && path.resolve(shell) !== path.resolve(p.bundle)) {
    out.push(usesBundle && inBundle(shell)
      ? { name: 'NODE_EXTRA_CA_CERTS in your environment', ok: false, blocking: false, detail: `${shell} is combined into ${p.bundle}, which Claude Code uses (its settings value replaces yours). Point your variable at ${p.bundle} so both orders work` }
      : { name: 'NODE_EXTRA_CA_CERTS in your environment', ok: false, blocking: false, detail: `${shell} is not in what Claude Code uses (its settings value replaces yours), so those certificates are not trusted by it now (WebFetch or MCP through a TLS-inspecting proxy may fail). Run do-it-all-claude-code mode api to combine them` });
  }
  return out;
}

const CREDENTIAL_KEYS = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'];

/** API-key mode checks (decision 130): settings, project overrides, TLS, keychain, proxy, supervisor. */
export async function apiChecks(i: ApiCheckInput): Promise<Check[]> {
  const out: Check[] = [];
  const mode = i.cfg.apiMode!;
  out.push({ name: 'claude code (API mode)', ok: versionAtLeast(i.claudeVersion, MIN_CLAUDE_API), blocking: true,
    detail: versionAtLeast(i.claudeVersion, MIN_CLAUDE_API) ? 'sends the gateway hint headers' : `need >= ${MIN_CLAUDE_API.join('.')} for the prompt and request-class headers (have ${i.claudeVersion || 'none'})` });
  // the user settings the mode needs
  const problems: string[] = [];
  let settingsEnv: Record<string, unknown> = {};
  try {
    const s = readJsonFile<Record<string, any>>(i.settingsFile, {});
    const env = s.env && typeof s.env === 'object' ? s.env as Record<string, unknown> : {};
    settingsEnv = env;
    const helper = String(s.apiKeyHelper ?? '');
    if (mode === 'proxy') {
      if (!(isRouterHelper(helper) && helper.includes('local-token'))) problems.push('apiKeyHelper is not the router\'s local-token helper');
      const want = proxyBaseUrl(i.cfg.proxyPort ?? 0, i.cfg.proxy?.tls === true);
      if (env.ANTHROPIC_BASE_URL !== want) problems.push(`env.ANTHROPIC_BASE_URL is ${JSON.stringify(env.ANTHROPIC_BASE_URL)}, not ${want}`);
      if (env[HINT_HEADERS_ENV] !== '1') problems.push(`env.${HINT_HEADERS_ENV} is not "1"`);
    } else {
      if (!(isRouterHelper(helper) && helper.includes('key-helper'))) problems.push('apiKeyHelper is not the router\'s keychain key helper');
      if (typeof env.ANTHROPIC_BASE_URL === 'string' && /127\.0\.0\.1|localhost/.test(env.ANTHROPIC_BASE_URL)) problems.push('env.ANTHROPIC_BASE_URL still points at the local proxy');
    }
    for (const k of ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']) if (k in env) problems.push(`env.${k} is set and takes precedence over apiKeyHelper`);
  } catch (e) { problems.push(e instanceof SettingsParseError ? e.message : String(e)); }
  out.push({ name: `Claude Code settings (${mode})`, ok: problems.length === 0, blocking: true,
    detail: problems.length ? `${problems.join('; ')} (run do-it-all-claude-code mode ${mode})` : i.settingsFile });
  // a corporate proxy, both ways: Claude Code must not send its requests for 127.0.0.1 to it (network-config), and
  // the router's proxy reaches the API through it (egress)
  const corp = claudeCodeProxy(settingsEnv, i.env);
  if (mode === 'proxy' && corp) {
    const missing = uncoveredNoProxy(settingsEnv, i.env, i.cfg.proxyPort ?? 0);
    out.push({ name: 'Claude Code and your proxy', ok: !missing.length, blocking: true,
      detail: missing.length
        ? `${corp.name} is ${corp.shown}, and ${missing.join(' / ')} does not name 127.0.0.1: Claude Code would send its requests for the local proxy, local token included, to that proxy. Run do-it-all-claude-code mode api (it adds 127.0.0.1 and localhost to NO_PROXY in Claude Code's settings)`
        : `${corp.name} is ${corp.shown}; NO_PROXY keeps Claude Code's requests for the local proxy off it` });
  }
  if (mode === 'proxy') out.push(...localTlsChecks(i.cfg, settingsEnv, i.env, i.now?.() ?? new Date()));
  if (mode === 'proxy') {
    try {
      const e = upstreamProxy(i.env);
      if (e) out.push({ name: 'API through your proxy', ok: true, blocking: false, detail: `the router's proxy reaches the API through ${e.shown} (${e.from}, from this shell's environment when the proxy starts); TLS to the API is verified end to end` });
    } catch (e) {
      out.push({ name: 'API through your proxy', ok: false, blocking: true, detail: `${(e as Error).message}; the router's proxy does not start until this is fixed` });
    }
  }
  // a project's own settings override the user's
  for (const f of [path.join(i.projectDir, '.claude', 'settings.json'), path.join(i.projectDir, '.claude', 'settings.local.json')]) {
    let s: Record<string, any>;
    try { s = readJsonFile<Record<string, any>>(f, {}); } catch { continue; }
    const env = s.env && typeof s.env === 'object' ? s.env as Record<string, unknown> : {};
    const set = [...CREDENTIAL_KEYS.filter(k => k in env).map(k => `env.${k}`), ...(s.apiKeyHelper !== undefined ? ['apiKeyHelper'] : [])];
    if (set.length) out.push({ name: 'project settings override', ok: false, blocking: false,
      detail: `${f} sets ${set.join(', ')}: in that project Claude Code does not use the router's ${mode} settings (it may send requests elsewhere)` });
  }
  if (i.env.ANTHROPIC_AUTH_TOKEN) out.push({ name: 'ANTHROPIC_AUTH_TOKEN in environment', ok: false, blocking: true,
    detail: 'it takes precedence over apiKeyHelper, so requests would not carry the router\'s credential; unset it' });
  if (i.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') out.push({ name: 'NODE_TLS_REJECT_UNAUTHORIZED', ok: false, blocking: true,
    detail: '0 turns off TLS verification: the proxy refuses to start (it does not send the key without it)' });
  const ks = await i.keyStatus();
  const keyHelp: Record<string, string> = {
    not_found: 'no API key stored: run do-it-all-claude-code key set',
    unavailable: 'the OS keychain tool is not available (Windows PowerShell 5.1, macOS security, Linux secret-tool)',
    constrained_language: 'PowerShell runs in ConstrainedLanguage mode (device policy): keychain access is blocked, API-key mode cannot work here',
  };
  out.push({ name: 'API key in the OS keychain', ok: ks === 'present', blocking: true, detail: ks === 'present' ? 'present' : keyHelp[ks] ?? `keychain check failed (${ks})` });
  if (mode === 'proxy' && i.cfg.proxyPort) {
    const h = await i.proxyHealth(i.cfg.proxyPort);
    if (h?.other) {
      // decision 156: what answers does not prove it is this router's proxy. The user's own node process is most likely
      // an older proxy or one restarting after a TLS switch (a warning); another user's or an unknown one is treated as
      // a squatter (blocking). The helper gives none of them a token.
      const holder = await (i.proxyHolder ?? proxyHolder)(i.cfg.proxyPort);
      const proves = `it cannot prove it holds the local token${i.cfg.proxy?.tls ? ' or present the router\'s certificate' : ''}`;
      out.push(holder.own
        ? { name: 'proxy', ok: false, blocking: false, detail: `port ${i.cfg.proxyPort} is answered by ${holder.phrase}, which does not prove it is this router's proxy: most likely an older proxy, or one restarting after a TLS switch. do-it-all-claude-code stop, then do-it-all-claude-code start` }
        : { name: 'proxy', ok: false, blocking: true, detail: `port ${i.cfg.proxyPort} is answered by ${holder.phrase}, which is not this router's proxy (${proves}). The helper gives it no token. Stop it, then do-it-all-claude-code start` });
    } else out.push({ name: 'proxy', ok: !!h?.ok, blocking: false,
      detail: h?.ok ? `running on 127.0.0.1:${i.cfg.proxyPort} -> ${h.upstream ?? '?'}${h.via ? ` via ${h.via}` : ''}` : `not answering on 127.0.0.1:${i.cfg.proxyPort}: API calls fail until it runs (do-it-all-claude-code start), or switch with do-it-all-claude-code mode direct` });
  }
  const degraded = Object.entries(i.supervise?.children ?? {}).filter(([, c]) => c.state === 'degraded').map(([n, c]) => `${n} (${c.restarts} restarts)`);
  if (degraded.length) out.push({ name: 'supervisor', ok: false, blocking: false, detail: `keeps failing: ${degraded.join(', ')}; see the logs in ${paths.logsDir()}` });
  return out;
}

/**
 * Decision 168: the plugin Claude Code and the daemon use. An install made by this release's init uses the effective
 * plugin generated in the router home (templates plus role overrides): it must be generated from the current
 * templates, and every role file in it must hold the role floor (one that does not is blocking: Claude Code would
 * load it). An older install keeps using the plugin as shipped until init is run again.
 */
export function effectivePluginCheck(cfg: CliConfig): Check {
  const name = 'plugin';
  if (!cfg.pluginTemplateDir) return { name, ok: true, blocking: false, detail: `${cfg.pluginDir ?? 'not set'} (as shipped); run do-it-all-claude-code setup again to use role edits` };
  const dir = cfg.pluginDir ?? '';
  if (!fs.existsSync(path.join(dir, '.claude-plugin', 'plugin.json'))) return { name, ok: false, blocking: true, detail: `${dir} is missing: run do-it-all-claude-code setup (or start: the daemon generates it)` };
  const problems = pluginRoleProblems(dir);
  if (problems.length) return { name, ok: false, blocking: true, detail: `${problems.map(p => `${p.role}: ${p.errors.map(e => `${e.path}: ${e.message}`).join('; ')}`).join(' | ')}: run do-it-all-claude-code reload (it regenerates the files)` };
  let stamp: { templateHash?: string } = {};
  try { stamp = JSON.parse(fs.readFileSync(path.join(dir, GENERATED_STAMP), 'utf8')) as { templateHash?: string }; } catch { /* below */ }
  let current = '';
  try { current = templateHash(cfg.pluginTemplateDir); } catch { /* below */ }
  if (!current) return { name, ok: false, blocking: false, detail: `the templates at ${cfg.pluginTemplateDir} cannot be read: ${dir} stays as it was generated` };
  if (stamp.templateHash !== current) return { name, ok: false, blocking: false, detail: `${dir} was generated from older templates: run do-it-all-claude-code reload (or restart the daemon)` };
  // review L3: each role file must be exactly what its template and override give (the daemon regenerates otherwise)
  const differs = ROLE_NAMES.filter(role => {
    const template = readText(path.join(cfg.pluginTemplateDir!, 'agents', `${role}.md`));
    if (template === null) return false;
    let actual: string | null = null;
    try { const f = path.join(dir, 'agents', `${role}.md`); if (fs.lstatSync(f).isFile()) actual = fs.readFileSync(f, 'utf8'); } catch { /* missing */ }
    return actual !== expectedRole(routerHome(), role, template).text;
  });
  if (differs.length) return { name, ok: false, blocking: false, detail: `${differs.join(', ')}: not what the template and your changes give (edited by hand?): run do-it-all-claude-code reload, and make role changes with \`role edit\`` };
  return { name, ok: true, blocking: false, detail: `${dir} (generated from ${cfg.pluginTemplateDir})` };
}

export interface PluginValidation { code: number | null; out: string }
export type PluginValidator = (pluginDir: string) => PluginValidation | null;

/** Runs `claude plugin validate <dir>` — a local check (no `claude -p`, no model call, no API). null when claude is not found. */
export const realPluginValidator: PluginValidator = pluginDir => {
  try {
    const o = { encoding: 'utf8' as const, timeout: 20000, windowsHide: true };
    // On Windows claude is a .cmd shim; the dir is the only argument (no user-controlled flags), so shell:true is safe.
    const out = process.platform === 'win32'
      ? execSync(`claude plugin validate "${pluginDir}"`, o)
      : execFileSync('claude', ['plugin', 'validate', pluginDir], o);
    return { code: 0, out };
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { status?: number | null; stdout?: string; stderr?: string };
    if (err.code === 'ENOENT') return null;   // claude not installed: the `claude code` check already covers that
    return { code: typeof err.status === 'number' ? err.status : 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
};

/**
 * Decision 186: the team office plugin loads in this Claude Code. "Loads" means the validator ends with
 * "✔ Validation passed"; any refusal about the README or an icon directory is printed before that line and does
 * not stop the office, so it is not a failure. Non-blocking. null (skipped) when claude is not found.
 */
export function pluginValidateCheck(pluginDir: string, r: PluginValidation | null): Check | null {
  if (!r) return null;
  const out = r.out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim();
  const ok = /^\s*(?:[✔✓]\s*)?Validation passed\b/m.test(out);
  const firstProblem = out.split('\n').map(l => l.trim()).filter(Boolean).find(l => /\b(error|invalid|failed|missing)\b/i.test(l));
  return { name: 'team office plugin', ok, blocking: false,
    detail: ok ? 'claude plugin validate passed' : `claude plugin validate did not pass${firstProblem ? `: ${firstProblem}` : ` (exit ${r.code ?? '?'})`}; run \`claude plugin validate "${pluginDir}"\`` };
}

/** Decision 164: the Bearer switch is off by default and stays for this release only; a warning while it is on. */
export function bearerApiCheck(cfg: CliConfig): Check | null {
  return cfg.bearerApi === 'on' ? { name: 'bearerApi', ok: false, blocking: false,
    detail: 'on: the daemon accepts the token as a Bearer header. This is deprecated and will be removed; every client of this release uses sealed calls, so take bearerApi out of config.json (or set it to "off") and restart the daemon' } : null;
}

/**
 * decision 192: the one-command install copies the bundled app into <home>/app so the daemon/proxy (and
 * auto-start) spawn from a stable path. Packaged only — in the workspace the checkout runs in place. Non-blocking:
 * a daemon already running is unaffected; this points a packaged install that skipped `setup` at it.
 */
/**
 * decision 206: on the classic Windows console the team office characters do not draw (they show as a list). An
 * info item (ok, non-blocking — not a problem), pointing at Windows Terminal, based on the shell doctor runs in.
 */
export function windowsTerminalCheck(env: NodeJS.ProcessEnv): Check | null {
  if (!classicWindowsConsole(env)) return null;
  return { name: 'terminal (team office)', ok: true, blocking: false, detail: `doctor is running in what looks like the classic Windows console. ${WINDOWS_TERMINAL_HINT}` };
}

export function homeAppCheck(mode: LayoutMode, present: boolean): Check | null {
  if (mode !== 'packaged') return null;
  return { name: 'installed app (home copy)', ok: present, blocking: false,
    detail: present ? 'the bundled app is in the router home (daemon and auto-start run from it)'
      : 'not copied yet: run `do-it-all-claude-code setup` so the daemon and auto-start run from a stable copy (an evicted npx cache / a switched Node cannot then break them)' };
}

export async function doctor(env: NodeJS.ProcessEnv = process.env): Promise<Check[]> {
  const checks: Check[] = [];
  const node = process.versions.node;
  const nodeOk = versionAtLeast(node, MIN_NODE);
  checks.push({ name: 'node', ok: nodeOk, blocking: true, detail: nodeOk ? node : `${node} (need >= ${MIN_NODE.join('.')})` });
  const claude = installedClaudeVersion();
  const claudeOk = versionAtLeast(claude, MIN_CLAUDE);
  checks.push({ name: 'claude code', ok: claudeOk, blocking: true, detail: claudeOk ? claude : `${claude || 'not found'} (need >= ${MIN_CLAUDE.join('.')})` });
  const cfg = readConfig();
  checks.push({ name: 'setup', ok: !!cfg && fs.existsSync(paths.token()), blocking: true, detail: cfg ? `port ${cfg.daemonPort}` : 'run do-it-all-claude-code setup' });
  const homeApp = homeAppCheck(resolveLayout(import.meta.url).mode, !!resolveHomeApp(routerHome()));   // decision 192
  if (homeApp) checks.push(homeApp);
  const previous = legacyHomeCheck(env);   // decision 161
  if (previous) checks.push(previous);
  if (cfg) {
    // decision 156: who answers on the daemon port (sealed; a program without the token is named, never trusted)
    let daemonToken = '';
    try { daemonToken = fs.readFileSync(paths.token(), 'utf8').trim(); } catch { /* init check above */ }
    const id = await daemonIdentity(cfg.daemonPort, daemonToken);
    if (id.who === 'other') {
      const owner = await portOwner(cfg.daemonPort);
      checks.push({ name: 'daemon', ok: false, blocking: true, detail: `${otherOnPort(cfg.daemonPort)}${owner ? ` (${owner})` : ''}` });
    } else checks.push({ name: 'daemon', ok: id.who === 'ours', blocking: false, detail: id.who === 'ours' ? `running (${id.version ?? '?'})` : 'not running: Claude Code works, but without routing' });
    const st = id.who === 'ours' ? await daemonStatus(cfg.daemonPort) : null;
    if (st) checks.push(hookClientCheck(st, cfg.daemonPort));
    // decision 138: what auto-release does now (from the daemon), or what the config file will make it do
    if (st?.routing) checks.push(...routingChecks(st.routing));
    else { const a = configuredAutoRelease(cfg); checks.push({ name: 'auto-release (config)', ok: true, blocking: false, detail: autoReleaseSummary(a.mode, a.rate) }); }
  }
  if (cfg?.apiMode) {
    let token = '';
    try { token = fs.readFileSync(path.join(routerHome(), 'proxy-token'), 'utf8').trim(); } catch { /* reported by the proxy check */ }
    checks.push(...await apiChecks({
      cfg, env, claudeVersion: claude, settingsFile: defaultClaudeSettings(env), projectDir: process.cwd(),
      keyStatus: () => keyStatus(), proxyHealth: port => proxyHealth(port, token), supervise: readSuperviseStatus(),
    }));
  }
  checks.push(...environmentChecks(env));
  const term = windowsTerminalCheck(env); if (term) checks.push(term);   // decision 206
  if (cfg) checks.push({ name: 'prompt text', ok: true, blocking: false, detail: promptStorageSummary(cfg.recordPrompts) });   // decision 142
  if (cfg) checks.push(updateCheckLine(cfg));   // decision 163
  if (cfg) checks.push(effectivePluginCheck(cfg));   // decision 168
  // decision 186: does the team office plugin validate in this Claude Code? (non-blocking; skipped if claude is absent)
  if (cfg?.pluginDir) { const v = pluginValidateCheck(cfg.pluginDir, realPluginValidator(cfg.pluginDir)); if (v) checks.push(v); }
  // review L3: a packaged install copies the apiKeyHelpers into the router home; warn if a copy drifted from the
  // installed one (a Node-version change, say). `start` refreshes them. [] in the workspace.
  if (cfg) for (const h of staleHelpers()) checks.push({ name: `apiKeyHelper (${h})`, ok: false, blocking: false, detail: 'the router-home copy differs from the installed one: run do-it-all-claude-code start to refresh it' });
  const bearer = cfg ? bearerApiCheck(cfg) : null;   // decision 164
  if (bearer) checks.push(bearer);
  // decision 142: the current repository's policy counts only once accepted
  try {
    const guard = await loadGuard(cfg?.pluginDir);
    checks.push(policyCheck(guard, process.cwd()));
    const folder = projectFolderCheck(guard.policyRoot(process.cwd()));   // decision 161
    if (folder) checks.push(folder);
  } catch { /* no plugin here */ }
  // decision 142: a settings backup made before it may hold a credential in plain text
  const held = backupCredentials(defaultClaudeSettings());
  if (held.length) checks.push({ name: 'settings backup', ok: false, blocking: false, detail: `${backupFile(defaultClaudeSettings())} holds ${held.join(', ')} in plain text: run do-it-all-claude-code init, which offers to remove it` });
  // Claude Code's own settings: the plugin enabled from two marketplaces, and whether workers' Bash is allowed
  const claudeSettings = readClaudeSettings(defaultClaudeSettings(env), process.cwd());
  const twice = duplicatePluginCheck(claudeSettings);
  if (twice) checks.push(twice);
  if (cfg) checks.push(workerPermissionsCheck(claudeSettings));
  const access = homeAccessCheck();
  if (access) checks.push(access);
  checks.push(...ladderBreakers(env));
  checks.push(estimatedCellsCheck());   // decision 225: list the estimated grid cells
  return checks;
}
