// Phase 1 event handlers (spec 3.4, 3.5). Every event of a session runs through the session queue;
// the slow part of SubagentStop (verify commands) runs outside the queue and its result is written
// back through the queue, so parallel subagents of the same session are not held up.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ACCEPTANCE_RULE_VERSION, ACCEPT_WINDOW_PROMPTS, DEFAULT_DIFFICULTY, MAX_STEP_UPS, PRICING_PER_MTOK, PROVISIONAL_BUDGET_USD, ROUTER_TOOL_PREFIX, RouterToolCall, dissatisfactionRule, holdoutDraw, isReask, promptSimilarity, afterEasyPass, afterOtherResult, afterRaise, atDispatch, costUsd, decideEscalation, formatTriageContext, isRouterToolName, l3SignalRoles, ladderStep,
  difficultyRank, effectiveRoleText, getProjectWorktree, isRoleName, leadModelClass, maxDifficulty, memberStartCell, modelJump, normalizeLeadTriage, parseRoleFile, profileNotch, profileOf, projectHasWorktreeBaseRef, readProjectState, redact, roleCallValues, roleFloorProblems, routerToolDef, routerToolErrorText, routerToolName, setProjectWorktree, stepIndex, stepUp, triage, workTreeRoot, writeProjectState,
  type Checkability, type Difficulty, type DifficultySource, type LeadModelClass, type Level, type ProjectIsolationInput, type ReportResultInput, type ReportTriageInput, type RequestEscalationInput, type RequestScopeInput, type Role, type RouterDecision,
  type LadderId, type RouterEvent, type RouterToolErrorCode, type RouterToolName, type RouterToolResult, type Step, type TeamPreset, type TriageResult, type Usage,
  type UpdateNotice, type VerifySignal,
} from '@do-it-all-claude-code/core';
import type { ConfigFile } from './config.ts';
import { AWAITING_USER_MARKER, agentMessageFrom, awaitsUser, classifyPrompt } from './continuation.ts';
import { LeadNotes, type LeadNote } from './lead-notes.ts';
import { checksByKind, checksPhrase, notRun } from './checks.ts';
import { changedFiles, fileFingerprint, headRef, repoRoot, takeSnapshot } from './git.ts';
import { writeJsonAtomic, type HomeLayout } from './home.ts';
import type { AcceptState, AgentRow, ClientRow, Holdout, Ledger, RequestRow, SlotRow, SubtaskChanges, SubtaskFile, SubtaskReview, SubtaskRow } from './ledger.ts';
import { errorText, nullLogger, type Logger } from './log.ts';
import { cleanVerifyEnv, verifyEnv, withoutEnvValues } from './env.ts';
import { eventPayload, minimalPayload, storedPromptKind, tailText } from './payload.ts';
import { matchesScope } from './glob.ts';
import { PresetResolver } from './presets.ts';
import { crossCheck, type CrossCheck } from './proxyusage.ts';
import { MAX_RECORD_FILES, checkEndState, requestChanges, requestEndState, subtaskFileChanges, takeRequestSnapshot, type ChangeStats, type RequestEndState, type RequestSnapshot } from './record.ts';
import { parseReportVerdict, reportAsksForScope, type ReportVerdict } from './review.ts';
import { PromptMemory, acceptanceBlob, addSignal, newAcceptState, storedAcceptance } from './accept.ts';
import { LEAD_CLASSES, RELEASE_LEVELS, applyRelease, releaseChange, routingHoldoutRate, routingMode, routingView, type RoutingView } from './routing.ts';
import { BASH_NOT_FOUND, verifyShell, type Shell } from './shell.ts';
import { checkAgentCall, concurrentWriterProblem, isAgentTool, managedRole, parseDifficultyTag, parseScope, parseTag, resolveCallDifficulty, scopeChangesSource, scopeFileBody, startStep, stepOf, widenSoloBugScope } from './policy.ts';
import { classifyProbe, isCheckable, probeCommand, probeTestCommand, PROBE_TIMEOUT_MS } from './checkability.ts';
import { SessionQueue } from './queue.ts';
import { TicketStore, addGlobs, removeGlobs, sortScopeGlobs, toolUseIdOf } from './tools.ts';
import {
  mainTranscriptFromSubagent, readEditedPaths, readLastModelAt, readLeadUsage, readSubtaskTag, readTranscriptUsage, readUserPrompts, subagentTranscriptPath, waitForQuiet,
  type LeadUsage, type TranscriptUsage,
} from './transcript.ts';
import {
  MAX_REPRO_FILES, MAX_REPRO_RUNS, REPRO_START_NOTE, checkAtStop, defaultRepro, editNote, isTestFile, isTestSupport, leadNote, parseReproTag, pickTemplate, reproMode,
  resolveReproTemplates, runRepro, treePath, type ReproRecord, type ReproTag, type ReproTemplate, type StopCheck,
} from './repro.ts';
import { resolveVerifyCommands } from './verify-source.ts';
import { isNotStarted } from './not-started.ts';
import { COMMAND_TIMEOUT_MS, SHARED_BUSY_MARK, TOTAL_TIMEOUT_MS, existsInTree, isEnvFailure, runCommand, runVerify, subagentChanges, type VerifyCommand, type VerifyPlan } from './verify.ts';

export interface VerifySettings {
  commandTimeoutMs: number;
  totalTimeoutMs: number;
  /** Override of the command source (tests). Default: role file x-router.verify, project verify.json. */
  resolveCommands?: (i: { role: string; cwd: string; repoRoot?: string; baseRef?: string }) => Promise<VerifyCommand[]>;
  /** Override of the verify shell (tests). Default: verifyShell(), decision 98. */
  shell?: Shell;
  /** Override of the reproduction templates (tests). Default: the project's verify.json "repro" list, else the built-in ones. */
  reproTemplates?: readonly ReproTemplate[];
}

export interface RouterOptions {
  ledger: Ledger;
  home: HomeLayout;
  config?: ConfigFile;
  logger?: Logger;
  presets?: Record<Level, TeamPreset>;
  verify?: Partial<VerifySettings>;
  secrets?: string[];
  now?: () => Date;
  /** Decision 163: a newer release, for the session start (shown to the user only) and the status view. */
  updates?: { sessionNotice(): string | undefined; status(): UpdateNotice | null };
  /**
   * Decision 219: give each worker the user's request, read from the lead's transcript when the worker starts, and
   * refuse a first Agent call of a request whose request cannot be read. Default on; the tests that post hook events
   * without a transcript turn it off.
   */
  requestHandover?: boolean;
}

type Deferred = { deferred: () => Promise<() => RouterDecision> };
type Outcome = RouterDecision | Deferred;
interface Ctx { requestId: string | null }

const NONE: RouterDecision = {};
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export interface RoleView { role: string; slot: number; step: string; model: string; effort: string; status: string; subtaskId: string | null }
export interface StatusView {
  request: null | {
    id: string; sessionId: string; level: Level; preset: string; status: string; createdAt: string;
    budgetUsd: number; usedUsd: number; leadCostUsd: number; confidence: number; source: string;
    leadDirect: boolean;               // decision 87: the lead does the work itself (L0)
    outcome: string | null;            // direct | delegated | no_delegation, set when the request closes
    presetSource: string | null;       // default | user | project | user+project (teams.yaml)
    forcedFrom: string | null;         // decision 107: the rules' level when config.forceLevel planned another
    replannedFrom: string | null;      // T6: the lead-direct level before the first router Agent call
    leadModel: string | null;          // decision 117: the lead's model when the request opened
    leadClass: string | null;          // opus | sonnet | haiku | other
    difficulty?: Difficulty;           // decision 230: the request's difficulty, when set
    difficultySource?: DifficultySource;   // lead | router | default
    checkability?: Checkability;       // decision 231: whether the router can check the result here (probing | checkable | unchecked | no-tests)
  };
  roles: RoleView[];
  costUsd: number;
  /** costUsd includes estimates from task notifications (decision 84). */
  costEstimated: boolean;
  /** Some subagent costs are unknown and not in costUsd. */
  costUnknown: boolean;
  sessionCostUsd: number;
  /** Decision 97: the node, router home and port the hooks of the latest sessions report (latest 10). */
  clients: ClientRow[];
  /** Spec 3.5 step changes: a miss raises a slot one step; stepping down after easy results waits for review scores. */
  stepAdjust: { up: 'on'; down: 'on' | 'off' };
  /** Decision 138: auto-release mode, holdout share, and per lead class and level the two arms and what the rule says. */
  routing: RoutingView;
  /** Decision 163: a newer release while the update check is on (the status line shows "update <version>"). */
  update: UpdateNotice | null;
}

export class Router {
  readonly ledger: Ledger;
  readonly #home: HomeLayout;
  #config: ConfigFile;
  readonly #log: Logger;
  #resolver: PresetResolver;
  readonly #verify: VerifySettings;
  readonly #secrets: string[];
  /** Decision 142: each agent's forwarded verify variables, for its lifetime; the ledger keeps the names only. */
  readonly #agentEnv = new Map<string, Record<string, string>>();
  /** Agents whose report asked for paths outside their scope (decision 145); read once for the lead's line, in memory only. */
  readonly #scopeAsked = new Set<string>();
  readonly #now: () => Date;
  readonly #queue = new SessionQueue();
  readonly #abort = new AbortController();
  /** Decision 231: the checkability probe's verdict per repo + HEAD, so sibling requests of a repo reuse it (a pending probe is its Promise). */
  readonly #checkProbes = new Map<string, Checkability | Promise<Checkability>>();
  /** Decision 232 (item 4): the latest checkability per session cwd, read synchronously when the brief is built so it can list the cells. */
  readonly #checkByCwd = new Map<string, Checkability>();
  readonly #inflight = new Set<Promise<unknown>>();        // verify runs (outside the queue)
  readonly #snapshots = new Map<string, Promise<RequestSnapshot | undefined>>();   // T7: request start states being taken
  readonly #prompts = new PromptMemory();                   // decision 137: the last prompts of a session, in memory only
  readonly #tickets = new TicketStore();                    // decision 134: PreToolUse of a router tool -> its tools/call
  readonly #updates: RouterOptions['updates'];
  readonly #leadNotes: LeadNotes;                           // subtask results the lead has not read yet (lead-notes.ts)

  constructor(o: RouterOptions) {
    this.ledger = o.ledger;
    this.#home = o.home;
    this.#config = o.config ?? {};
    this.#log = o.logger ?? nullLogger;
    this.#basePresets = o.presets;
    this.#resolver = this.#makeResolver();
    this.#verify = { commandTimeoutMs: COMMAND_TIMEOUT_MS, totalTimeoutMs: TOTAL_TIMEOUT_MS, ...o.verify };
    this.#secrets = o.secrets ?? [];
    this.#now = o.now ?? (() => new Date());
    this.#updates = o.updates;
    this.#leadNotes = new LeadNotes(this.#home.root, this.#now);
    this.#requestHandover = o.requestHandover !== false;
  }

  readonly #basePresets: Record<Level, TeamPreset> | undefined;
  /** review #5 (budgets) and the teams.yaml layers (decision 88 gap) */
  #makeResolver(): PresetResolver {
    return new PresetResolver({
      ...(this.#basePresets ? { base: this.#basePresets } : {}), homeRoot: this.#home.root, log: this.#log,
      ...(this.#config.budgetsUsd ? { budgets: this.#config.budgetsUsd } : {}),
      ...(this.#config.delegateFrom ? { delegateFrom: this.#config.delegateFrom } : {}),
      profile: profileOf(this.#config),   // decision 194
    });
  }

  /** The folder a session last worked in, as its hooks reported it (memory only; the Team and Settings tabs read it). */
  readonly #sessionCwd = new Map<string, string>();
  sessionCwd(sessionId: string): string | undefined {
    return this.#sessionCwd.get(sessionId);
  }

  /** The configuration the router runs on (the profile's values included). */
  get config(): ConfigFile {
    return this.#config;
  }

  /**
   * Decision 168: config.json as written by the settings core, from the next event on. What is read at start only
   * (recordPrompts' cleanup, eventRetentionDays' timer, bearerApi) waits for the next daemon start.
   */
  applyConfig(config: ConfigFile): void {
    this.#config = config;
    this.#resolver = this.#makeResolver();
    this.#roleTools.clear();
  }

  /** Handles one event in session order and returns what the client should do. */
  async process(ev: RouterEvent): Promise<RouterDecision> {
    const key = ev.sessionId || '_';
    if (ev.sessionId && ev.cwd && !ev.agentId) {
      if (this.#sessionCwd.size >= 500 && !this.#sessionCwd.has(ev.sessionId)) this.#sessionCwd.clear();
      this.#sessionCwd.set(ev.sessionId, ev.cwd);
    }
    const out = await this.#queue.run(key, () => this.#handle(ev));
    if (!('deferred' in out)) return out;
    const work = out.deferred();
    this.#inflight.add(work);
    let finish: () => RouterDecision;
    try {
      finish = await work;
    } finally {
      this.#inflight.delete(work);
    }
    return this.#queue.run(key, finish);
  }

  /** Resolves when no event is queued and no verification is running. */
  async drain(): Promise<void> {
    while (this.#queue.size || this.#inflight.size) {
      await Promise.allSettled([...this.#inflight]);
      await this.#queue.drain();
    }
  }

  /** Kills running verify commands (daemon shutdown); their stops are answered without a verdict. */
  abort(): void {
    this.#abort.abort();
  }

  #at(): string {
    return this.#now().toISOString();
  }

  async #handle(ev: RouterEvent): Promise<Outcome> {
    const ctx: Ctx = { requestId: null };
    if (ev.leadModel && !ev.agentId) {
      // decision 218: an event replayed from the spool (a SessionStart while the daemon was down) counts from the
      // time the hook ran; the ledger keeps a record seen later than that
      try { this.ledger.setSessionLeadModel(ev.sessionId, ev.leadModel, ev.spooled && ev.receivedAt ? ev.receivedAt : this.#at()); } catch { /* best effort */ }
    }
    try {
      switch (ev.type) {
        case 'prompt_submit': return this.#withLeadNotes(ev, this.#promptSubmit(ev, ctx));
        case 'pre_tool_use': return this.#withLeadNotes(ev, this.#preToolUse(ev, ctx));
        case 'subagent_start': return await this.#subagentStart(ev, ctx);
        case 'subagent_stop': return this.#subagentStop(ev, ctx);
        case 'post_tool_use': return this.#withLeadNotes(ev, this.#postToolUse(ev, ctx));
        case 'session_start': return this.#sessionStart(ev, ctx);
        case 'stop': return await this.#stop(ev, ctx);
        case 'pre_compact': return this.#preCompact(ev, ctx);
        default: return NONE;
      }
    } catch (e) {
      this.#log.error('handler failed', { type: ev.type, sessionId: ev.sessionId, error: errorText(e) });
      return NONE;   // fail open: the client keeps working without the router
    } finally {
      this.#record(ev, ctx);
    }
  }

  #record(ev: RouterEvent, ctx: Ctx): void {
    try {
      this.ledger.insertEvent({
        sessionId: ev.sessionId, requestId: ctx.requestId, agentId: ev.agentId ?? null, type: ev.type,
        toolName: ev.toolName ?? null, receivedAt: ev.receivedAt || this.#at(), spooled: ev.spooled === true,
        // decision 99: env names only; decisions 141-142: the minimal form unless recordPrompts is on
        // decision 149: an edit tool's event is the path only even with recordPrompts on (it covers prompt text, not file contents)
        payload: eventPayload(this.#config.recordPrompts === true && !EDIT_TOOLS.has(ev.toolName ?? '') ? withoutEnvValues(ev.raw) : minimalPayload(withoutEnvValues(ev.raw)), this.#secrets),
      });
    } catch (e) {
      this.#log.error('event record failed', { type: ev.type, error: errorText(e) });
    }
  }

  /**
   * Decision 205: a subtask result the lead has not read goes with whatever the lead's hook answers: next to the
   * tool result for a tool call, into the turn for a prompt. Each result is handed over once (lead-notes.ts).
   */
  #withLeadNotes(ev: RouterEvent, out: Outcome): Outcome {
    if (ev.agentId || ev.spooled || 'deferred' in out) return out;
    const notes = this.#takeLeadNotes(ev);
    if (!notes.length) return out;
    const text = notes.map(n => this.#leadNoteText(n)).join('\n');
    return { ...out, context: out.context ? `${out.context}\n${text}` : text };
  }

  /** The results waiting for this session's lead, taken for the hook that is being answered (and logged: which hook). */
  #takeLeadNotes(ev: RouterEvent): LeadNote[] {
    if (ev.spooled) return [];
    const notes = this.#leadNotes.take(ev.sessionId);
    if (notes.length) this.#log.info('subtask results handed to the lead', { sessionId: ev.sessionId, with: ev.type, ...(ev.toolName ? { tool: ev.toolName } : {}), subtasks: notes.map(n => n.subtaskId) });
    return notes;
  }

  /**
   * What the lead reads for a waiting note: the subtask's result line as it is now (a raise, the budget or a
   * review may have changed what it should do since the note was written), else the line that was written.
   */
  #leadNoteText(n: LeadNote): string {
    try {
      const agent = this.ledger.getAgent(n.agentId);
      const sub = agent?.requestId && agent.subtaskId ? this.ledger.getSubtask(agent.requestId, agent.subtaskId) : undefined;
      if (sub && sub.status !== 'pending' && sub.status !== 'running') return this.#subtaskResult(n.agentId) ?? n.text;
    } catch { /* the written line */ }
    return n.text;
  }

  /** Leaves a finished subtask's result line for the lead's next hook. Nothing is left while the subtask still runs. */
  #leaveLeadNote(sessionId: string, agentId: string | null | undefined): void {
    if (!agentId) return;
    try {
      const agent = this.ledger.getAgent(agentId);
      if (!agent?.requestId || !agent.subtaskId) return;
      const sub = this.ledger.getSubtask(agent.requestId, agent.subtaskId);
      if (!sub || sub.status === 'pending' || sub.status === 'running') return;
      const asked = this.#scopeAsked.has(agentId);   // read once when the lead is told; writing the note is not that
      const text = this.#subtaskResult(agentId);
      if (asked) this.#scopeAsked.add(agentId);
      if (!text) return;
      if (!this.#leadNotes.add(sessionId, { agentId, subtaskId: sub.id, text: redact(text, this.#secrets) })) {
        this.#log.warn('subtask result not left for the lead: the note could not be written', { agentId, subtaskId: sub.id });
      }
    } catch (e) {
      this.#log.error('lead note failed', { agentId, error: errorText(e) });
    }
  }

  /**
   * A background subagent's own report reached the lead (its hand-back message). When its stop is already
   * judged, the result line; while the router still checks it, a line that says so, so the lead does not run
   * the build or the tests in the meantime.
   */
  #handbackNote(agentId: string): string | undefined {
    const agent = this.ledger.getAgent(agentId);
    if (!agent?.requestId || !agent.subtaskId) return undefined;
    const sub = this.ledger.getSubtask(agent.requestId, agent.subtaskId);
    if (!sub) return undefined;
    if (sub.status !== 'pending' && sub.status !== 'running') return this.#subtaskResult(agentId);
    return `[do-it-all-claude-code] subtask ${sub.id} (${sub.role}): the message above is the subagent's own report. The router is still checking it (the scope, then the verify commands); `
      + 'the result comes with your next tool result or with the task notification. Until then do not run the build or the tests yourself, and do not tell the user the work is done.';
  }

  /** Decision 142: verify variables stay in memory (at most 500 agents); the ledger records their names. */
  #rememberEnv(agentId: string, env: Record<string, string>): void {
    this.#agentEnv.delete(agentId);
    this.#agentEnv.set(agentId, env);
    while (this.#agentEnv.size > 500) this.#agentEnv.delete(this.#agentEnv.keys().next().value!);
    this.ledger.updateAgent(agentId, { verifyEnv: Object.keys(env).sort() });
  }

  // ------------------------------------------------------------------ prompt_submit

  #promptSubmit(ev: RouterEvent, ctx: Ctx): RouterDecision {
    if (ev.agentId) return NONE;
    const prompt = ev.prompt ?? '';
    const latest = this.ledger.latestRequest(ev.sessionId);
    // The adapter's promptOrigin / notification fields decide; without them the prompt prefix is checked.
    const fromAdapter = ev.notification ? true : ev.promptOrigin === undefined ? undefined : ev.promptOrigin === 'notification';
    const cls = classifyPrompt(prompt, latest, fromAdapter);
    ctx.requestId = latest?.id ?? null;
    if (cls.kind === 'command') return NONE;
    // Audit #12: a prompt replayed from the spool is history. A duplicate of a prompt already seen is
    // ignored; one older than the session's latest request is recorded as a closed request of its own
    // time and never closes the newer one or continues it.
    const promptId = str(ev.raw.prompt_id);
    if (cls.kind === 'new' && promptId && this.ledger.requestByPromptId(ev.sessionId, promptId)) return NONE;
    if (ev.spooled && latest && ev.receivedAt && latest.createdAt > ev.receivedAt) {
      if (cls.kind === 'new') this.#newRequest(ev, prompt, undefined, { createdAt: ev.receivedAt, closedAt: ev.receivedAt });
      return NONE;
    }
    if (cls.kind === 'notification') {
      // Part of the current request: no triage, no new request, no context. A request closed by the lead's
      // Stop is reopened so Agent calls made while handling the result stay in it; one awaiting the user stays so.
      if (latest?.status === 'closed') this.ledger.setRequestStatus(latest.id, 'open', this.#at());
      this.#expireStale(ev.sessionId);
      // Results left for the lead (lead-notes.ts) go with this prompt, whichever agent it is about.
      const waiting = this.#takeLeadNotes(ev);
      const agentId = notificationTaskId(ev, prompt);
      if (agentId && !agentMessageFrom(prompt)) {
        // before the result lines are made: a killed or failed status and a cost estimate change what they say
        this.#notificationStatus(agentId, ev, prompt);
        this.#notificationEstimate(agentId, prompt, latest);
        // decision 234 (item 2): the worker's turn ended without coming back to fix its one verify failure; finalize
        // it with the verify result now, so the lead gets a real line (not "no verification result yet") and does
        // not run the long checks itself.
        this.#finalizeStuckFailOnce(agentId, this.#at());
      }
      const notes = waiting.map(n => this.#leadNoteText(n));
      if (agentId) {
        // An agent's own message is its report handed back: no status, no usage, and it can arrive before its stop is judged.
        const handback = agentMessageFrom(prompt) !== undefined;
        // Decision 85: an async Agent result reaches the lead with its notification, so the subtask's verdict goes
        // with it, unless the lead has read that verdict already (it was left as a note and taken by an earlier hook).
        if (!waiting.some(n => n.agentId === agentId) && !this.#leadNotes.delivered(agentId)) {
          const own = handback ? this.#handbackNote(agentId) : this.#subtaskResult(agentId);
          if (own) notes.push(own);
        }
      }
      return notes.length ? { context: notes.join('\n') } : NONE;
    }
    if (cls.kind === 'level') return this.#routerLevel(ev, cls.level, latest, ctx);
    if ((cls.kind === 'resume' || cls.kind === 'continue') && latest) {
      if (cls.kind === 'continue') this.#acceptOnPrompt(ev, prompt, 'continue', latest.id);   // decision 137
      this.ledger.reopenRequest(latest.id, this.#at());
      // An HITL answer continues silently; /router resume re-reads the ledger into the lead's context.
      return cls.kind === 'resume' ? { context: this.#summary(latest.id, 'resumed') } : NONE;
    }
    if (latest && latest.status !== 'closed') {
      this.ledger.setRequestStatus(latest.id, 'closed', this.#at());   // superseded by the new prompt
      this.#recordClose(latest.id, ev);
    }
    this.#acceptOnPrompt(ev, prompt, 'new');   // decision 137: this prompt is in the window of the requests before it
    const req = this.#newRequest(ev, prompt);
    ctx.requestId = req.id;
    if (!ev.spooled) this.#prompts.remember(ev.sessionId, req.id, prompt, this.#now().getTime());
    const notice = !ev.spooled && req.leadClass && routingMode(this.#config) === 'on' ? this.ledger.takeReleaseNotice(req.leadClass) : undefined;   // decision 138
    return { context: this.#triageContext(req.triage, req.team, ev.cwd, req.leadModel, { ask: !ev.spooled }), ...(notice ? { userMessage: notice } : {}) };
  }

  /** The brief for the lead; an uncertain triage also names the L2 team the lead would call (core). */
  #triageContext(t: TriageResult, team: TeamPreset, cwd: string | undefined, leadModel: string | null, opts: { ask?: boolean; checkability?: Checkability } = {}): string {
    // Decision 232 (item 4): when the probe has settled the cwd's checkability, the brief lists each role's cells so the
    // lead can dispatch without a router_report_triage round trip; while 'probing' it keeps the 231 report line.
    const checkability = opts.checkability ?? this.#checkabilityForBrief(cwd);
    const parts = [formatTriageContext(t, team, this.#resolver.resolve(cwd, leadModel ?? undefined).presets,
      { leadClass: leadModelClass(leadModel ?? undefined), fableOptIn: this.#config.fableOptIn === true, profile: profileOf(this.#config), checkability })];   // decisions 225, 226, 232
    // the reproduce-first lines are about a coder subtask: a request the lead does itself, with no team to switch
    // to in its brief, does not carry them
    const noTeamInBrief = team.leadDirect === true && (t as { kind?: string }).kind !== 'uncertain';
    if (reproMode(this.#config) !== 'off' && !noTeamInBrief) parts.push(REPRO_BRIEF);
    // decision 192 (Q3): the one-time project-setup note, on a LIVE delegation only. A replayed (spooled) prompt's
    // context reaches no one, so it must not consume the one ask (opts.ask === false then). Two sessions' first
    // prompts racing may both read "not asked" and both get the note — at most twice, which is fine.
    if (team.leadDirect !== true && opts.ask !== false) { const ps = this.#projectSetupBrief(cwd); if (ps) parts.push(ps); }
    return parts.join('\n');
  }

  /**
   * decision 192 (Q3): the first time the router delegates in a project that has not been set up, add a one-time
   * note telling the lead to ask the user whether to turn on git-worktree isolation. It is recorded as "asked"
   * (no decided value yet) so it is added once per project even if the lead never asks; `project enable|disable`
   * decides it. Returns '' when there is nothing to add (no cwd / not a git work tree / already asked or decided).
   */
  #projectSetupBrief(cwd: string | undefined): string {
    if (!cwd) return '';
    const root = workTreeRoot(cwd);
    if (!root) return '';
    const home = this.#home.root;
    if (readProjectState(root, home)) return '';   // already asked or decided
    // A project already set up for isolation (an earlier `init`, or worktree.baseRef set by hand) is not asked:
    // record it as decided on, from the project settings, so the office shows it on and the measurement harness
    // (which writes baseRef and runs claude -p) is never stopped by a [router:awaiting-user] prompt.
    if (projectHasWorktreeBaseRef(root)) {
      try { writeProjectState({ path: root, worktree: 'on', decidedAt: this.#at(), source: 'project-settings' }, home); } catch { /* ignore */ }
      return '';
    }
    try { writeProjectState({ path: root, askedAt: this.#at() }, home); } catch { return ''; }
    return PROJECT_SETUP_BRIEF;
  }

  /**
   * Decisions 117, 218: the lead's model for a new request. The hook input's when it names one. Else there are
   * two observations, and the one seen later counts: the session's record (SessionStart of an interactive
   * session, the status line, which follows /model at once) and the model of the main transcript's latest
   * assistant message (the model that answered last). A transcript line without a time counts as the later one.
   * With neither, ANTHROPIC_MODEL of the session's environment as the relay hook saw it (a -p run's first
   * prompt). Undefined: not known ('other', decision 144).
   */
  #leadModelFor(ev: RouterEvent): string | undefined {
    if (ev.leadModel) return ev.leadModel;
    const answered = readLastModelAt(str(ev.raw.transcript_path));
    let seen: { model: string; seenAt: string } | undefined;
    try { seen = this.ledger.sessionLead(ev.sessionId); } catch { /* best effort */ }
    if (answered && seen) return answered.at !== undefined && seen.seenAt > answered.at ? seen.model : answered.model;
    return answered?.model ?? seen?.model ?? ev.launchModel;
  }

  /** Opens a request; a pending `/router level` of the session (kept in the ledger) applies to it and is used up. */
  #newRequest(ev: RouterEvent, prompt: string, rationale?: string, when: { createdAt?: string; closedAt?: string } = {}): RequestRow {
    const leadModel = this.#leadModelFor(ev);
    const { presets, source } = this.#resolver.resolve(ev.cwd, leadModel);
    const t = triage({ prompt, ...(ev.cwd ? { cwd: ev.cwd } : {}) }, presets);
    if (rationale) t.rationale = rationale;
    // Decision 107: a forced level (benchmarks, debugging) wins over the rules and over /router level.
    const forced = this.#config.forceLevel;
    const opened = this.ledger.tx(() => {
      const manual = forced ? undefined : this.ledger.getPendingLevel(ev.sessionId);
      const final = forced ? this.#forcedTriage(t, forced, presets) : manual ? this.#manualTriage(t, manual, presets) : t;
      const id = `r-${randomUUID()}`;
      // decision 138: a request the rules planned may be handled lead-direct on purpose (holdout, released level)
      const plan = forced || manual || ev.spooled || when.closedAt
        ? { triage: final, team: presets[final.level] }
        : this.#routingPlan(id, final, presets, leadModelClass(leadModel));
      const req = this.ledger.createRequest({
        id, sessionId: ev.sessionId, promptId: str(ev.raw.prompt_id) ?? null,
        createdAt: when.createdAt ?? (ev.spooled && ev.receivedAt ? ev.receivedAt : this.#at()),
        ...(when.closedAt ? { closedAt: when.closedAt } : {}),
        triage: plan.triage, team: plan.team, presetSource: source, leadModel: leadModel ?? null, leadClass: leadModelClass(leadModel),
        ...('holdout' in plan && plan.holdout ? { holdout: plan.holdout } : {}),
        ...(forced ? { forcedFrom: t.level } : {}),
        // decision 231: forced by config (benchmarks/tests), else "probing" for a live request until the background probe resolves
        ...(this.#config.forceCheckability ? { checkability: this.#config.forceCheckability }
          : !when.closedAt && !ev.spooled && ev.cwd ? { checkability: 'probing' as const } : {}),
      });
      if (!manual) return req;
      this.ledger.clearPendingLevel(ev.sessionId);
      this.ledger.setOverriddenTriage(req.id, t);
      return this.ledger.getRequest(req.id)!;
    });
    // Decision 232 (item 4): the lead now often skips router_report_triage (the brief lists the cells), so a request
    // the router floored to HARD gets the Opus-worker budget headroom here, at open, not only on a report.
    let req2 = opened;
    if (!when.closedAt && opened.triage.difficulty === 'hard' && opened.triage.difficultySource === 'router'
        && opened.team.leadDirect !== true && this.#config.budgetsUsd?.[opened.level] === undefined) {
      const bumped = Math.round(Math.max(opened.budgetUsd, PROVISIONAL_BUDGET_USD.L2) * 1.5 * 100) / 100;
      if (bumped > opened.budgetUsd) req2 = this.ledger.setRequestDifficulty(opened.id, 'hard', 'router', bumped);
    }
    if (!when.closedAt) this.#opened(req2, ev, prompt);
    return req2;
  }

  /** T7: the work tree at the request's start (taken after the hook answers) and, opt-in, its prompt. */
  #opened(req: RequestRow, ev: RouterEvent, prompt: string): void {
    if (this.#config.recordPrompts === true && prompt) this.ledger.setRequestPrompt(req.id, redact(prompt, this.#secrets).slice(0, 16_384));
    if (ev.spooled || !ev.cwd) return;
    const snap = takeRequestSnapshot(ev.cwd).catch(e => {
      this.#log.warn('request start state not recorded', { requestId: req.id, error: errorText(e) });
      return undefined;
    });
    this.#snapshots.set(req.id, snap);
    this.#track(snap.then(s => this.#queue.run(ev.sessionId || '_', () => {
      if (s) this.ledger.setRequestSnapshot(req.id, s);
      this.#snapshots.delete(req.id);
    })));
    this.#probeCheckability(req, ev.cwd);   // decision 231: find out if the router can check this request's result here
  }

  /**
   * Decision 231: probe once, in the background, whether the router can CHECK this request's result here — does the
   * repo's verify test command actually start in this environment? Cached per repo + HEAD so sibling requests reuse
   * it. The verdict is stamped on the request (StatusView.request.checkability, the office, router_get_plan) and
   * drives where a source-changing coder starts: checkable → a cheap worker raised on a miss; not checkable → Opus.
   */
  #probeCheckability(req: RequestRow, cwd: string | undefined): void {
    if (!cwd || this.#config.forceCheckability) return;   // decision 231: forced value is stamped at createRequest; no probe
    this.#track(this.#resolveCheckability(cwd).then(got => this.#stampCheckability(req, got)));
  }

  /** Decision 232 (item 4): start the probe at SessionStart so the first request's brief may already have the verdict. */
  #warmCheckability(cwd: string | undefined): void {
    if (!cwd || this.#config.forceCheckability) return;
    this.#track(this.#resolveCheckability(cwd).then(() => {}, () => {}));
  }

  /** Decision 231/232: the checkability for a cwd, from the per repo+HEAD cache (probing it if new); also fills #checkByCwd. */
  async #resolveCheckability(cwd: string): Promise<Checkability> {
    const root = await repoRoot(cwd).catch(() => undefined);
    if (!root) { this.#checkByCwd.set(cwd, 'no-tests'); return 'no-tests'; }   // not a git work tree: nothing to run here
    const head = (await headRef(root).catch(() => '')) ?? '';
    const key = `${root}@${head}`;
    let got = this.#checkProbes.get(key);
    if (got === undefined) {
      const p = this.#runCheckProbe(root, head).catch(() => 'unchecked' as Checkability);
      this.#checkProbes.set(key, p);
      got = await p;
      this.#checkProbes.set(key, got);
    } else if (typeof got !== 'string') {
      got = await got;
    }
    this.#checkByCwd.set(cwd, got);
    return got;
  }

  /** Decision 232 (item 4): checkability to list in the brief, read synchronously; 'probing' until a prior probe (or SessionStart warm-up) settled this cwd. */
  #checkabilityForBrief(cwd: string | undefined): Checkability {
    if (this.#config.forceCheckability) return this.#config.forceCheckability;
    return (cwd ? this.#checkByCwd.get(cwd) : undefined) ?? 'probing';
  }

  #stampCheckability(req: RequestRow, c: Checkability): void {
    this.#track(this.#queue.run(req.sessionId || '_', () => {
      if (this.ledger.getRequest(req.id)) this.ledger.setRequestCheckability(req.id, c);
    }));
  }

  /** Runs the probe command (pytest collects only; other runners run as given) and reads whether the tests started. */
  async #runCheckProbe(root: string, head: string): Promise<Checkability> {
    const { commands } = await resolveVerifyCommands({
      role: 'coder', repoRoot: root, ...(head ? { baseRef: head } : {}),
      ...(this.#config.pluginDir ? { pluginDir: this.#config.pluginDir } : {}),
      readRole: role => { try { return this.#roleText(role); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw e; } },
    });
    const testCmd = probeTestCommand(commands);
    if (!testCmd) return 'no-tests';
    const cmd = probeCommand(testCmd);
    const env = verifyEnv();
    const shell = await verifyShell(env);
    if (!shell.ok) return 'unchecked';
    const r = await runCommand(cmd, root, PROBE_TIMEOUT_MS, this.#abort.signal, { env, shell });
    if (r.aborted) return 'probing';
    if (r.timedOut) return 'unchecked';
    return classifyProbe(cmd, r.output, r.code);
  }

  /** Background work the daemon waits for before it closes the ledger. */
  #track(p: Promise<unknown>): void {
    const work = p.catch(e => this.#log.error('background work failed', { error: errorText(e) }));
    this.#inflight.add(work);
    void work.finally(() => this.#inflight.delete(work));
  }

  /**
   * T7: the request-end record, written each time a request closes (a request reopened by a task
   * notification and closed again is written again): the triage and its features, the plan, what changed
   * in the work tree, time, subtasks, verify failures and costs, including the lead's own usage read from
   * the main session's transcript. Runs after the hook answers.
   */
  #recordClose(requestId: string, ev: RouterEvent): void {
    for (const a of this.ledger.listAgents(requestId)) this.#agentEnv.delete(a.agentId);   // decision 142: their lifetime ends here
    const transcript = str(ev.raw.transcript_path);
    this.#track((async () => {
      const req = this.ledger.getRequest(requestId);
      if (!req) return;
      const snap = (await this.#snapshots.get(requestId)) ?? this.ledger.getRequestSnapshot<RequestSnapshot>(requestId);
      const prompts = this.ledger.promptEvents(requestId);
      const span = {
        promptIds: new Set(prompts.map(p => p.promptId).filter((x): x is string => !!x)),
        from: req.createdAt, to: req.closedAt ?? this.#at(),
      };
      await waitForQuiet(transcript);
      // What the request changed is what the work tree showed at the end of its last turn (#takeTurnEnd), not
      // what it shows now: by now the user may have reverted the change, or the next request may be editing.
      // Read here only when no turn end was seen (a turn that was interrupted, a spooled stop).
      const turnEnd = this.ledger.getEndState<RequestEndState>(requestId);
      const taken = turnEnd?.takenAt !== undefined;
      const [fresh, lead, agents] = await Promise.all([
        taken || !snap ? Promise.resolve(null) : this.#readTurnEnd(requestId, snap),
        readLeadUsage(transcript, span),
        this.#rereadAgents(requestId, transcript),
      ]);
      await this.#queue.run(ev.sessionId || '_', () => {
        for (const a of agents) this.#applyReread(a, requestId);
        const settled = this.ledger.getAcceptState(requestId)?.done === true;
        const end = taken ? turnEnd! : fresh;
        if (!taken && end?.files.length && !settled) this.ledger.setEndState(requestId, end);
        this.#writeRecord(requestId, end?.changes ?? null, lead, prompts, end?.list);
        if (taken && !turnEnd!.files.length && !settled) this.ledger.setEndState(requestId, null);   // nothing to look at again
      });
    })());
  }

  /**
   * The cost of every agent of a request, read again when the request closes: a subagent whose last lines
   * came after its stop, and one that never stopped (still running, or cut off when the session ended;
   * its transcript is found next to the main one) are counted as far as their transcript goes.
   */
  async #rereadAgents(requestId: string, mainTranscript: string | undefined): Promise<Array<{ agentId: string; subtaskId: string | null; running: boolean; usage: TranscriptUsage }>> {
    const out: Array<{ agentId: string; subtaskId: string | null; running: boolean; usage: TranscriptUsage }> = [];
    for (const a of this.ledger.listAgents(requestId)) {
      const file = a.transcriptPath ?? subagentTranscriptPath(mainTranscript, a.agentId);
      if (!file || !fs.existsSync(file)) continue;
      await waitForQuiet(file, 200, 1000);
      out.push({ agentId: a.agentId, subtaskId: a.subtaskId, running: !a.stoppedAt, usage: await readTranscriptUsage(file) });
    }
    return out;
  }

  /** Replaces an agent's transcript cost when the new read found more API calls than were recorded. */
  #applyReread(a: { agentId: string; subtaskId: string | null; running: boolean; usage: TranscriptUsage }, requestId: string): void {
    if (!a.usage.ok || !a.usage.models.length) return;
    const recorded = this.ledger.listCosts(requestId).filter(c => c.agent_id === a.agentId && c.source === 'transcript').reduce((s, c) => s + Number(c.calls ?? 0), 0);
    const found = a.usage.models.reduce((s, m) => s + m.calls, 0);
    if (found <= recorded) return;
    const managed = !!a.subtaskId;
    this.#recordTranscriptCost({ type: 'subagent_stop', sessionId: '', raw: {} } as unknown as RouterEvent, a.agentId, requestId, a.subtaskId, a.usage, managed,
      a.running ? 'partial: the subagent had not stopped when the request closed' : undefined);
    this.#log.info('subagent cost read again at request close', { requestId, agentId: a.agentId, calls: { recorded, found }, running: a.running });
  }

  #writeRecord(requestId: string, changes: ChangeStats | null, lead: LeadUsage, prompts: Array<{ promptId: string | null; notification: boolean }>, files?: SubtaskFile[]): void {
    const at = this.#at();
    if (lead.ok) {
      this.ledger.replaceLeadCosts(requestId, lead.models.map(m => ({
        requestId, subtaskId: null, agentId: null, source: 'lead' as const, modelId: m.modelId, calls: m.calls,
        inputTokens: m.inputTokens, outputTokens: m.outputTokens, cacheWriteTokens: m.cacheWriteTokens, cacheReadTokens: m.cacheReadTokens,
        usd: m.usd, createdAt: at, ...(m.usd === null ? { note: `unknown: no price for model ${m.modelId}` } : {}),
      })));
      if (lead.matchedBy === 'time' && prompts.some(p => p.promptId)) {
        this.#log.warn('lead usage: none of the request\'s prompt ids is in the transcript; matched by time instead', { requestId });
      }
    } else {
      this.#log.warn('lead usage not recorded', { requestId, reason: lead.reason });
    }
    const r = this.ledger.getRequest(requestId);
    if (!r) return;
    const subs = this.ledger.listSubtasks(requestId);
    const costs = this.ledger.listCosts(requestId);
    const proxy = this.#proxyCosts(requestId);   // decision 130: proxy rows are the cost source when there are any
    const subCost = (id: string) => round6(costs.filter(c => c.subtask_id === id && proxy.counts(String(c.source)) && c.usd !== null)
      .reduce((a, c) => a + Number(c.usd), 0));
    // the rules' own judgement: not a manual /router level and not the T6 re-plan
    type Judged = TriageResult & { kind?: string; rule?: string; teamScore?: number; l3Signs?: boolean; features?: Record<string, unknown> };
    const all = [r.overriddenTriage, r.replannedFrom, r.triage].filter((x): x is TriageResult => !!x) as Judged[];
    const judged = all.find(t => t.source !== 'manual' && !/^re-planned at L[23]/.test(t.rationale)) ?? (r.triage as Judged);
    const extras = this.ledger.requestExtras(requestId);
    const closedAt = r.closedAt ?? at;
    const durationMs = Math.max(0, Date.parse(closedAt) - Date.parse(r.createdAt));
    const flags = this.ledger.costFlags(requestId);
    const outcome = r.outcome ?? (subs.length ? (r.leadEdits ? 'lead_takeover' : 'delegated') : r.team.leadDirect ? 'direct' : 'no_delegation');
    const notifications = prompts.filter(p => p.notification).length;
    const acceptance = this.#acceptAtClose(requestId, changes, subs.length);   // decision 137
    const record = {
      version: 1,
      triage: {
        kind: judged.kind ?? null, level: r.forcedFrom ?? judged.level, confidence: judged.confidence, source: judged.source,
        rule: judged.rule ?? null, teamScore: judged.teamScore ?? null, l3Signs: judged.l3Signs ?? null, taskType: judged.taskType, rationale: judged.rationale,
      },
      features: judged.features ?? null,
      plan: {
        level: r.level, preset: r.preset, leadDirect: r.team.leadDirect === true, presetSource: r.presetSource, budgetUsd: r.budgetUsd,
        forcedFrom: r.forcedFrom, replannedFrom: r.replannedFrom?.level ?? null,
        manualLevel: [r.triage, r.replannedFrom, r.overriddenTriage].find(t => t?.source === 'manual')?.level ?? null,
        leadModel: r.leadModel, leadClass: r.leadClass,
        holdout: r.holdout,   // decision 138
      },
      acceptance: acceptanceBlob(acceptance, ACCEPTANCE_RULE_VERSION),
      outcome,
      // decision 145: the lead's own edits after it delegated (why the outcome is lead_takeover)
      ...(r.leadEdits ? { leadEdits: { calls: r.leadEdits, files: r.leadEditFiles } } : {}),
      changes,
      ...(files?.length ? { files } : {}),   // decision 193: the changed files with the most changed lines, by name
      time: { durationMs, activeMs: Math.max(0, durationMs - extras.awaitingMs), awaitingMs: extras.awaitingMs },
      turns: { prompts: prompts.length, notifications, continuations: Math.max(0, prompts.length - 1 - notifications) },
      subtasks: subs.map(s => ({
        id: s.id, role: s.role, slot: s.slot, step: s.step, upCount: s.upCount, status: s.status, verdict: s.verdict, attempts: s.attempts, costUsd: subCost(s.id),
        ...(s.difficulty ? { difficulty: s.difficulty, difficultySource: s.difficultySource } : {}),   // decision 230
        ...(s.review ? { review: { verdict: s.review.verdict, by: s.review.by } } : {}),
      })),
      // decision 135: where each slot ended, with the raises that still count and its step-downs
      slots: this.ledger.getSlots(requestId).map(x => ({ role: x.role, slot: x.slot, step: x.step, ups: x.upCount, downs: x.downCount })),
      // decision 127: the lead's own size judgement (router_report_triage), a label for calibrating the triage
      ...((lt) => (lt ? { leadTriage: lt } : {}))(this.ledger.getLeadTriage<Record<string, unknown>>(requestId)),
      verifyFailures: this.ledger.listAgents(requestId).reduce((a, x) => a + x.failCount, 0),
      runningAtClose: subs.filter(s => s.status === 'running' || s.status === 'pending').map(s => s.id),
      lead: lead.ok
        ? { calls: lead.calls, model: lead.leadModel, models: lead.models, usd: round6(r.leadCostUsd), matchedBy: lead.matchedBy }
        : { calls: null, model: null, models: [], usd: null, reason: lead.reason },
      costs: {
        subtaskUsd: round6(r.usedUsd), leadUsd: lead.ok || proxy.source === 'proxy' ? round6(r.leadCostUsd) : null, totalUsd: round6(r.usedUsd + r.leadCostUsd),
        estimated: flags.estimated, unknown: flags.unknown, budgetExceeded: r.usedUsd > r.budgetUsd,
        source: proxy.source, ...(proxy.crossCheck.length ? { crossCheck: proxy.crossCheck } : {}),
      },
    };
    this.ledger.upsertRecord({
      requestId, sessionId: r.sessionId, createdAt: r.createdAt, closedAt, kind: record.triage.kind, level: record.triage.level, finalLevel: r.level,
      outcome, changedFiles: changes?.changedFiles ?? null, linesAdded: changes?.linesAdded ?? null, linesRemoved: changes?.linesRemoved ?? null,
      durationMs, activeMs: record.time.activeMs, subtaskUsd: record.costs.subtaskUsd, leadUsd: record.costs.leadUsd, totalUsd: record.costs.totalUsd,
      record, prompt: extras.prompt, acceptance: storedAcceptance(acceptance), acceptSignals: acceptance.signals,
    });
    this.#evaluateRelease(r.leadClass);   // decision 138
  }

  #manualTriage(base: TriageResult, level: Level, presets: Record<Level, TeamPreset>): TriageResult {
    const p = presets[level];
    return withKind({
      ...base, level, source: 'manual', confidence: 1, preset: p.id, budgetUsd: p.budgetUsd,
      rationale: `manual level via /router level (rule result was ${base.level}, source=${base.source}, confidence=${base.confidence.toFixed(2)})`,
    }, p);
  }

  /** Decision 107: the request is planned at the forced level; the rules' result stays in the rationale. */
  #forcedTriage(base: TriageResult, level: Level, presets: Record<Level, TeamPreset>): TriageResult {
    const p = presets[level];
    return withKind({
      ...base, level, preset: p.id, budgetUsd: p.budgetUsd,
      rationale: `forced ${level}; rule said ${base.level} (source=${base.source}, confidence=${base.confidence.toFixed(2)}): ${base.rationale}`,
    }, p);
  }

  /**
   * `/router level <L>` (decision): with a request in progress in this session (open or
   * awaiting the user), re-plan it at <L> (manual triage, new preset and budget; the replaced triage is
   * kept) and inject the new team brief; running subtasks keep their step, new Agent calls use the new
   * steps. Without one, <L> applies to the next request of the session.
   */
  #routerLevel(ev: RouterEvent, level: Level | null, latest: RequestRow | undefined, ctx: Ctx): RouterDecision {
    if (!level) return { userMessage: '[do-it-all-claude-code] usage: /router level L0|L1|L2|L3' };
    if (latest && latest.status !== 'closed') {
      const { presets } = this.#resolver.resolve(ev.cwd, latest.leadModel ?? undefined);
      const t = this.#manualTriage(latest.triage, level, presets);
      const team = presets[level];
      this.ledger.replanRequest(latest.id, t, team);
      this.ledger.reopenRequest(latest.id, this.#at());
      ctx.requestId = latest.id;
      return {
        context: [
          this.#triageContext(t, team, ev.cwd, latest.leadModel, { ask: !ev.spooled }),
          `[do-it-all-claude-code] level set manually to ${level} for request ${latest.id} (was ${latest.level}). Subtasks already running keep their step; new Agent calls must use the steps above.`,
        ].join('\n'),
      };
    }
    this.ledger.setPendingLevel(ev.sessionId, level, this.#at());
    return { context: `[do-it-all-claude-code] /router level ${level}: no request is in progress, so the next request in this session will run at level ${level} (manual).` };
  }

  /**
   * T6: re-plans a lead-direct request as a team request (preset, budget); the triage it had is kept for
   * learning. Decision 113: the first call picks the level: a role whose start step differs between the L2
   * and L3 teams (core l3SignalRoles, the same list the brief gives the lead) called at its L3 start step
   * means L3; anything else means L2 (a call that matches neither team is then denied against L2). An L3
   * team that is lead-direct is never chosen.
   */
  #escalate(req: RequestRow, ev: RouterEvent, role: Role, model: string | undefined, effort: string | undefined, onlyL3 = false): RequestRow {
    const { presets } = this.#resolver.resolve(ev.cwd, req.leadModel ?? undefined);
    const asked = stepOf(model, effort)?.step;
    const difficulty = req.triage.difficulty ?? DEFAULT_DIFFICULTY;
    const profile = profileOf(this.#config);
    const fableOptIn = this.#config.fableOptIn === true;
    const signals = presets.L3.leadDirect ? [] : l3SignalRoles(onlyL3 ? req.team : presets.L2, presets.L3, difficulty, profile, fableOptIn);
    // decision 226: the L3 signal cell comes from the difficulty table, not the raw preset start.
    const l3Cell = presets.L3.roles.find(r => r.role === role && r.count > 0);
    const level: Level = asked && signals.includes(role) && l3Cell && asked === memberStartCell(role, l3Cell.start, l3Cell.startSet, difficulty, profile, fableOptIn) ? 'L3' : 'L2';
    if (onlyL3 && level !== 'L3') return req;   // a team request stays at its level
    return this.#replanAs(req, level, presets, `the lead called a router subagent (${role} at ${asked ?? 'an unknown step'}) in a lead-direct ${req.level} request`);
  }

  /** The one place a request moves up to a team level: by the lead's first Agent call, or by router_report_triage. */
  #replanAs(req: RequestRow, level: Level, presets: Record<Level, TeamPreset>, why: string): RequestRow {
    const team = presets[level];
    const t = withKind({
      ...req.triage, level, preset: team.id, budgetUsd: team.budgetUsd,
      rationale: `re-planned at ${level}: ${why} (${req.triage.rationale})`,
    }, team);
    this.#log.info('request re-planned as a team request', { requestId: req.id, from: req.level, to: level });
    return this.ledger.escalateRequest(req.id, t, team);
  }

  /**
   * Decision 119: an L2 team request whose triage saw L3 signs (planned as L2) may still become L3 on its
   * first Agent call; not one set by /router level or config.forceLevel.
   */
  #offersL3(req: RequestRow): boolean {
    return (req.triage as { l3Signs?: unknown }).l3Signs === true && req.level === 'L2' && req.triage.source !== 'manual'
      && !req.forcedFrom && !req.replannedFrom && this.ledger.listSubtasks(req.id).length === 0;
  }

  /** The request an Agent call belongs to; when the prompt was missed (daemon restart) a default one is opened. */
  #currentRequest(ev: RouterEvent): RequestRow {
    const latest = this.ledger.latestRequest(ev.sessionId);
    if (latest && latest.status !== 'closed') return latest;
    return this.#newRequest(ev, '', 'no prompt seen by the router for this turn: default team');
  }

  // ------------------------------------------------------------------ pre_tool_use (Agent)

  /** Decision 178 (다): refusals of a concurrent writer, per request, subtask and reason. */
  readonly #writerRefusals = new Map<string, number>();
  /** Decision 219: whether the router gives workers the user's request (RouterOptions.requestHandover). */
  readonly #requestHandover: boolean;
  /** Decision 219: requests whose lead was told once that the router could not read the request (it then puts it in the prompt). */
  readonly #requestUnreadTold = new Set<string>();

  /**
   * Decision 219: the user's request as the worker gets it: the prompts the user typed in the request (the opening one
   * and the answers to the lead's questions), read from the lead's transcript, masked, cut at REQUEST_TEXT_MAX.
   * Undefined when they cannot all be read. The text is not kept: it goes into the hook's answer only.
   */
  #requestText(requestId: string, transcript: string | undefined): string | undefined {
    const count = Math.min(this.ledger.userPromptCount(requestId), MAX_REQUEST_PROMPTS);
    const prompts = count >= 1 ? readUserPrompts(transcript, count) : undefined;
    if (!prompts) return undefined;
    const text = prompts.map((p, i) => (i === 0 ? '' : 'The user\'s answer to the lead\'s question:\n') + redact(p, this.#secrets).trim()).join('\n\n');
    return text.length > REQUEST_TEXT_MAX ? `${text.slice(0, REQUEST_TEXT_MAX)}\n… (cut at ${REQUEST_TEXT_MAX} characters)` : text;
  }

  /** Decision 219: what a worker is told when it starts: the user's request, and the reproduction note when it applies. */
  #workerStart(sub: SubtaskRow, ev: RouterEvent): RouterDecision {
    const repro = this.#reproStart(sub, ev).context;
    let request: string | undefined;
    if (this.#requestHandover && !ev.spooled) {
      request = this.#requestText(sub.requestId, str(ev.raw.transcript_path));
      if (request === undefined) this.#log.warn('the user\'s request could not be read for a worker', { requestId: sub.requestId, subtaskId: sub.id });
      else this.#log.info('the user\'s request was given to a worker', { requestId: sub.requestId, subtaskId: sub.id, chars: request.length });
    }
    const parts = [request !== undefined ? `${REQUEST_NOTE}\n${REQUEST_OPEN}\n${request}\n${REQUEST_CLOSE}` : undefined, repro].filter((x): x is string => !!x);
    return parts.length ? { context: parts.join('\n\n') } : NONE;
  }

  #preToolUse(ev: RouterEvent, ctx: Ctx): RouterDecision {
    if (isRouterToolName(ev.toolName)) return this.#preRouterTool(ev, ctx);
    if (ev.agentId || !isAgentTool(ev.toolName)) {
      ctx.requestId = this.ledger.latestRequest(ev.sessionId)?.id ?? null;
      return NONE;   // subagent tool calls are checked by guard.mjs
    }
    const input = obj(ev.toolInput);
    const agentType = str(input.subagent_type);
    const role = managedRole(agentType);
    if (role === undefined) return NONE;
    let req = this.#currentRequest(ev);
    ctx.requestId = req.id;
    const prompt = str(input.prompt);
    const deny = (reason: string): RouterDecision => {
      this.#log.info('agent call denied', { requestId: req.id, reason });
      return { deny: { reason: `[do-it-all-claude-code] ${reason}` } };
    };
    if (role === null) return deny(`unknown router agent type "${agentType}". Use do-it-all-claude-code:architect, ui-designer, coder, reviewer or tester.`);
    const tag = parseTag(prompt);
    if (!tag) {
      return deny('the Agent prompt must start with "[subtask:<ID>]" on its first line (ID: letters, digits, "_", "-", "."; for example "[subtask:A1]"). '
        + 'Optionally put "[scope: <glob>, <glob>]" on the second line to set the files the subagent may edit.');
    }
    // decision 219: a reviewer's empty [scope: ] line was refused in 3 of 5 delegated runs of decision 213, and the
    // lead typed the whole brief again; a role whose file has no edit tool writes nothing, so the empty line stands
    const scope = parseScope(prompt, { readOnly: this.#roleReadOnly(role) });
    if (!scope.ok) return deny(`subtask ${tag}: ${scope.reason}`);
    // decision 175: a coder subtask may carry "[repro: required]" or "[repro: off <reason>]" after the scope line
    const reproOn = role === 'coder' && reproMode(this.#config) !== 'off';
    const reproTag = reproOn ? parseReproTag(prompt) : undefined;
    if (reproTag && !reproTag.ok) return deny(`subtask ${tag}: ${reproTag.reason}`);
    // Audit #12: the same Agent call seen twice (a spooled copy of an event already handled) is not dispatched again.
    const toolUseId = str(ev.raw.tool_use_id);
    if (toolUseId && this.ledger.subtaskByToolUseId(ev.sessionId, toolUseId)) return NONE;
    this.#expireStale(ev.sessionId);
    // T6 (decisions 104-111): the lead of a lead-direct request decided to delegate: the request becomes
    // a team request at L2, and this call is checked against the L2 team like any other.
    if (req.team.leadDirect) req = this.#escalate(req, ev, role, str(input.model), str(input.effort));
    // decision 119: an automatic L3 is planned with the L2 team; its brief offers the L3 team, which the
    // lead takes by making its first call at the L3 start step of a signal role
    else if (this.#offersL3(req)) req = this.#escalate(req, ev, role, str(input.model), str(input.effort), true);

    const subtasks = this.ledger.listSubtasks(req.id);
    const active = (s: SubtaskRow) => s.status === 'pending' || s.status === 'running';
    // Audit #10: a tag is busy while it runs in any request of the session (scope files are keyed by
    // session and tag). A subtask of this request that was allowed but never started may be re-dispatched.
    const neverStarted = (s: SubtaskRow) => s.requestId === req.id && s.status === 'pending' && !s.agentId;
    const tagBusy = this.ledger.activeSubtasksInSession(ev.sessionId).some(s => s.id === tag && !neverStarted(s));
    // decision 231 (item 7): a retry re-dispatches the SAME subtask with a scope never narrower than its first
    // attempt's, so the worker can still reach a cause it already found (a granted path included); the prior scope
    // and the call's are unioned. scope.ok is true here (checked above), so mutating allowed/unscoped is safe.
    if (scope.ok) {
      const prior = subtasks.find(s => s.id === tag);
      // only a RETRY (the prior attempt missed or ended unverified) is widened — not a fresh re-dispatch after a pass,
      // where the lead deliberately gives a new scope (decision 129).
      if (prior && prior.agentId && !neverStarted(prior) && (prior.status === 'failed' || prior.status === 'hitl')) {
        if (prior.unscoped) { scope.unscoped = true; scope.allowed = ['**']; }
        else if (!scope.unscoped) scope.allowed = [...new Set([...scope.allowed, ...prior.writeScope])];
      }
      // decision 236 (sympy-17630): a hard (bug) request with a single source-fixing coder and no parallel writer
      // gets its scope widened to the whole repository, so a [scope:] the lead set to the symptom file (without
      // tracing the cause) does not shut the coder out of the real fix. A multi-coder team or a running sibling
      // writer keeps its scope, so concurrent writers stay disjoint (decision 178).
      if (!scope.unscoped) {
        const otherActiveWriters = subtasks.filter(s => active(s) && s.id !== tag && WRITER_ROLES.has(s.role)).length;
        const coderCount = req.team.roles.find(r => r.role === 'coder' && r.count > 0)?.count ?? 0;
        if (widenSoloBugScope({ role, requestDifficulty: req.triage.difficulty ?? DEFAULT_DIFFICULTY, scope: scope.allowed, unscoped: scope.unscoped, coderCount, otherActiveWriters })) {
          this.#log.info('solo bug coder scope widened to the repository', { requestId: req.id, subtask: tag, from: scope.allowed });
          scope.allowed = ['**'];
          scope.unscoped = true;
        }
      }
    }
    // decision 230 (items 5, 6): this call's difficulty — its [difficulty:] tag, else the request's; a coder that can
    // change source files may not be tagged below a set request difficulty (resolveCallDifficulty raises it, source 'floor').
    const diffTag = parseDifficultyTag(prompt);
    const callDiff = resolveCallDifficulty({
      role, ...(diffTag ? { tag: diffTag } : {}),
      requestDifficulty: req.triage.difficulty ?? DEFAULT_DIFFICULTY,
      requestDifficultySet: req.triage.difficultySource === 'lead' || req.triage.difficultySource === 'router',
      scope: scope.allowed, unscoped: scope.unscoped,
    });
    const check = checkAgentCall({
      tag, role, level: req.level, preset: req.team, budgetUsd: req.budgetUsd, spentUsd: req.usedUsd,
      fableOptIn: this.#config.fableOptIn === true,
      // decisions 225, 226, 230, 231: the call's own difficulty, and — for a source-changing coder — whether the
      // router can check the result here, set the start cell.
      difficulty: callDiff.difficulty, profile: profileOf(this.#config),
      checkable: isCheckable(req.checkability), changesSource: scopeChangesSource(scope.allowed, scope.unscoped), tagged: diffTag !== undefined,
      busySlots: subtasks.filter(s => s.role === role && active(s) && s.id !== tag).map(s => s.slot),
      tagBusy,
      slotSteps: Object.fromEntries(this.ledger.getSlots(req.id).filter(x => x.role === role).map(x => [x.slot, x.step])),
      ...(str(input.model) ? { model: str(input.model)! } : {}),
      ...(str(input.effort) ? { effort: str(input.effort)! } : {}),
    });
    if (!check.ok) return ev.spooled ? NONE : deny(check.reason);
    // decision 178 (다): a writer sent while another writer of this request runs needs a scope no running writer shares
    // (in the shared working tree by default, decision 219); the reason says how to send it instead. After two refusals of the same subtask for the
    // same reason a third identical call is let through (logged); sending one writer after another always passes.
    const writerProblem = concurrentWriterProblem({
      tag, role, scope: scope.allowed, isolation: str(input.isolation),
      running: subtasks.filter(s => active(s) && s.id !== tag).map(s => ({ id: s.id, role: s.role, scope: s.writeScope })),
    });
    if (writerProblem && !ev.spooled) {
      const key = `${req.id}|${tag}|${writerProblem.kind}`;
      const refused = (this.#writerRefusals.get(key) ?? 0) + 1;
      if (refused <= 2) { this.#writerRefusals.set(key, refused); return deny(writerProblem.reason); }
      this.#writerRefusals.delete(key);
      this.#log.warn('a concurrent writer was let through after two refusals', { requestId: req.id, subtask: tag, kind: writerProblem.kind });
    }
    // Decision 219: the worker gets the user's request from the router, so the lead does not copy it. When the router
    // cannot read it (no transcript, as under --no-session-persistence), the lead is told once for the request and
    // sends the call again with the request in the prompt; a later call of the request goes through.
    if (this.#requestHandover && !ev.spooled && !this.#requestUnreadTold.has(req.id) && this.#requestText(req.id, str(ev.raw.transcript_path)) === undefined) {
      this.#requestUnreadTold.add(req.id);
      return deny(`subtask ${tag}: the router could not read the user's request from this session's transcript, so it cannot give it to the worker. Put the request in the prompt and send the call again.`);
    }

    // Compatibility #9: without its scope file the guard cannot hold the subagent to its scope, so the call
    // is denied (written first, so a failed write leaves no pending subtask behind).
    // decision 129: protected paths granted to this subtask id after a user turn stay granted for a new attempt
    const granted = this.ledger.getSubtask(req.id, tag)?.protectedGranted ?? [];
    try {
      writeJsonAtomic(this.#home.scopeFile(ev.sessionId, tag), scopeBody(scope.allowed, scope.unscoped, granted));
    } catch (e) {
      this.#log.error('scope file not written', { sessionId: ev.sessionId, subtask: tag, error: errorText(e) });
      if (!ev.spooled) return deny(`subtask ${tag}: the router could not write its scope file (${errorText(e).slice(0, 120)}); try the call again.`);
    }
    this.ledger.dispatchSubtask({
      requestId: req.id, id: tag, role, slot: check.slot, step: check.step, writeScope: scope.allowed,
      unscoped: scope.unscoped, agentType: agentType!, toolUseId: str(ev.raw.tool_use_id) ?? null, at: this.#at(),
      difficulty: callDiff.difficulty, difficultySource: callDiff.source,   // decision 230: the subtask's own difficulty
    });
    this.ledger.updateSubtask(req.id, tag, { repro: reproOn ? this.#reproAtDispatch(req, reproTag, scope.allowed, scope.unscoped) : null }, this.#at());
    this.#slotDispatched(req.id, role, check.slot);   // step-down (decision 135)
    return NONE;
  }

  // ------------------------------------------------------------------ subagent_start

  async #subagentStart(ev: RouterEvent, ctx: Ctx): Promise<RouterDecision> {
    const agentId = ev.agentId;
    if (!agentId) return NONE;
    const known = this.ledger.getAgent(agentId);
    // Decision 99: the toolchain variables the relay forwarded from this subagent's hook environment.
    const env = cleanVerifyEnv(ev.raw.verifyEnv ?? (ev as { verifyEnv?: unknown }).verifyEnv);
    // Session-end cleanup: store the worker's own transcript path now (Claude Code sends it on SubagentStart),
    // so a session that ends before this worker's SubagentStop can still have its cost read in the orphan sweep.
    const atp = str(ev.raw.agent_transcript_path);
    if (known) {
      if (env) this.#rememberEnv(agentId, env);
      if (atp) this.ledger.updateAgent(agentId, { transcriptPath: atp });
      // With async Agent runs, PostToolUse(Agent) ("async_launched") can arrive before SubagentStart and has
      // already confirmed the pairing (integration run 3, E2). The start state belongs to this event: keep
      // the cwd and take the work-tree snapshot now, so the stop check has its baseline.
      ctx.requestId = known.requestId;
      if (!known.snapshot || !known.cwd) {
        const snapshot = ev.cwd && !known.snapshot && !ev.spooled ? await takeSnapshot(ev.cwd).catch(() => undefined) : undefined;
        this.ledger.updateAgent(agentId, {
          ...(ev.cwd && !known.cwd ? { cwd: ev.cwd } : {}),
          ...(ev.agentType && !known.agentType ? { agentType: ev.agentType } : {}),
          ...(snapshot ? { snapshot } : {}),
        });
      }
      const sub = known.requestId && known.subtaskId ? this.ledger.getSubtask(known.requestId, known.subtaskId) : undefined;
      if (sub) {
        if (sub.status === 'pending') this.ledger.updateSubtask(sub.requestId, sub.id, { status: 'running' }, this.#at());
        this.#writeAgentFile(agentId, ev.sessionId, sub);
        return this.#workerStart(sub, ev);
      }
      return NONE;
    }
    const role = managedRole(ev.agentType);
    const base = { agentId, sessionId: ev.sessionId, agentType: ev.agentType ?? null, cwd: ev.cwd ?? null, startedAt: this.#at() };
    if (role === undefined || role === null) {
      ctx.requestId = this.ledger.latestRequest(ev.sessionId)?.id ?? null;
      this.ledger.insertAgent({ ...base, requestId: ctx.requestId, subtaskId: null, role: null, slot: null, step: null, snapshot: null, pairing: 'unmanaged' });
      return NONE;
    }
    // Audit #11: an agent pairs with a pending subtask of the session's current request only.
    // Audit E16: by the tag in its own transcript when that is already readable, else by start order.
    const current = this.ledger.latestRequest(ev.sessionId)?.id;
    const tag = readSubtaskTag(atp);
    const tagged = tag && current ? this.ledger.getSubtask(current, tag) : undefined;
    const byTag = tagged && tagged.status === 'pending' && !tagged.agentId && tagged.agentType === ev.agentType ? tagged : undefined;
    const sub = byTag ?? (current ? this.ledger.nextPendingSubtask(ev.sessionId, ev.agentType!, current) : undefined);
    // Audit #12: a replayed start comes after the fact; the tree now is not the start state (baseline unknown).
    const snapshot = ev.cwd && !ev.spooled ? await takeSnapshot(ev.cwd).catch(() => undefined) : undefined;
    if (!sub) {
      ctx.requestId = this.ledger.latestRequest(ev.sessionId)?.id ?? null;
      this.ledger.insertAgent({ ...base, requestId: ctx.requestId, subtaskId: null, role, slot: null, step: null, snapshot: snapshot ?? null, pairing: 'unmatched' });
      if (env) this.#rememberEnv(agentId, env);
      this.#log.warn('subagent started without a pending subtask', { agentId, agentType: ev.agentType });
      return NONE;
    }
    ctx.requestId = sub.requestId;
    this.ledger.insertAgent({ ...base, requestId: sub.requestId, subtaskId: sub.id, role: sub.role, slot: sub.slot, step: sub.step, snapshot: snapshot ?? null, pairing: byTag ? 'confirmed' : 'order' });
    if (env) this.#rememberEnv(agentId, env);
    if (atp) this.ledger.updateAgent(agentId, { transcriptPath: atp });   // session-end cleanup: the worker's transcript, for the orphan sweep
    this.ledger.updateSubtask(sub.requestId, sub.id, { agentId, status: 'running' }, this.#at());
    this.#writeAgentFile(agentId, ev.sessionId, sub);
    return this.#workerStart(sub, ev);
  }

  /** Audit E16: re-pairs an agent with the subtask its transcript's tag names (same request, same agent type, still active). */
  #pairByTag(agent: AgentRow, transcript: string | undefined): AgentRow | undefined {
    if (!agent.requestId || agent.pairing === 'unmanaged') return undefined;
    const tag = readSubtaskTag(transcript);
    if (!tag || tag === agent.subtaskId) return undefined;
    const sub = this.ledger.getSubtask(agent.requestId, tag);
    if (!sub || (sub.status !== 'pending' && sub.status !== 'running') || (agent.agentType && sub.agentType !== agent.agentType)) return undefined;
    this.#rebind(agent, sub, 'transcript tag');
    if (sub.status === 'pending') this.ledger.updateSubtask(sub.requestId, sub.id, { status: 'running' }, this.#at());
    return this.ledger.getAgent(agent.agentId);
  }

  /**
   * Spec 3.5: two failures in a row (a miss) raise the slot one ladder step; the next Agent call for that
   * slot must use it. After MAX_STEP_UPS raises (or at the top step) a further miss goes to the user.
   * Stepping down after easy results needs review scores and is not done yet.
   */
  #stepUpAfterMiss(requestId: string, sub: SubtaskRow, at: string, verdict: 'miss' | 'rejected' = 'miss'): void {
    const state = this.ledger.getSlots(requestId).find(x => x.role === sub.role && x.slot === sub.slot);
    const ups = state?.upCount ?? 0;
    const next = ups < MAX_STEP_UPS ? stepUp(sub.step, this.#config.fableOptIn === true) : null;
    if (!next) {
      this.ledger.updateSubtask(requestId, sub.id, { status: 'hitl', verdict }, at);
      this.#log.warn('miss with no step left to try: the user decides', { requestId, subtaskId: sub.id, step: sub.step, ups, verdict });
      return;
    }
    this.#raiseSlot(requestId, sub.role, sub.slot, next, ups + 1, at);
    this.ledger.addStepChange({ requestId, subtaskId: sub.id, role: sub.role, slot: sub.slot, from: state?.step ?? sub.step, to: next, reason: verdict === 'rejected' ? 'rejected' : 'miss', detail: null, at });
    this.ledger.updateSubtask(requestId, sub.id, { status: 'failed', verdict, upCount: ups + 1 }, at);
    this.#log.info('slot raised after a miss', { requestId, subtaskId: sub.id, role: sub.role, slot: sub.slot, from: sub.step, to: next, verdict });
  }

  /**
   * Decision 234 (item 2): a subtask the router blocked to fix after one verify failure (status 'running', verdict
   * 'fail_once') whose worker does not come back with a fix — it hit its turn limit, or its stop/notification
   * arrives with no new fix — is finalized now with the verify result the router already has, so the lead is never
   * told "no verification result yet" and never runs the long checks itself. Not-started / env / no-failure signals
   * leave it unverified (with decision 230's one stronger retry when it applies); a real verify failure is a miss,
   * raising the slot as any miss does. A no-op unless the subtask is still a dangling fail_once.
   */
  #finalizeStuckFailOnce(agentId: string, at: string): void {
    const agent = this.ledger.getAgent(agentId);
    if (!agent?.requestId || !agent.subtaskId) return;
    const sub = this.ledger.getSubtask(agent.requestId, agent.subtaskId);
    if (!sub || sub.status !== 'running' || sub.verdict !== 'fail_once') return;
    const failed = this.ledger.listSignals(agent.requestId, sub.id)
      .filter(x => x.agentId === agentId && x.attempt === agent.stopCount && !x.ok && !isEnvFailure(x));
    this.ledger.updateAgent(agentId, { stoppedAt: at });
    if (!failed.length || failed.every(isNotStarted)) {
      if (this.#unverifiedRetry(agent.requestId, sub, at)) return;
      this.ledger.updateSubtask(agent.requestId, sub.id, { status: 'hitl', verdict: 'unverified' }, at);
    } else {
      this.#stepUpAfterMiss(agent.requestId, sub, at);
    }
    this.#log.info('fail_once subtask finalized: the worker did not return to fix it (decision 234 item 2)', { agentId, subtaskId: sub.id, step: sub.step });
  }

  /**
   * Decision 225/230/231: a moderate/hard subtask that came back unverified (verify never ran) jumps the slot one
   * MODEL up, once per slot per request and within the request budget, before it is left to the lead. A routine
   * subtask is left unverified as before. Decision 231 (item 3): this blind retry fires ONLY when the subtask ran
   * below s5 (opus-high) — a strong start (s5+, e.g. a not-checkable coder) that ends unverified goes straight back
   * to the lead, since a costlier model that still cannot be verified is waste. Returns true when it jumped.
   */
  #unverifiedRetry(requestId: string, sub: SubtaskRow, at: string): boolean {
    const req = this.ledger.getRequest(requestId);
    if (!req) return false;
    // decision 230 (item 3): the SUBTASK's own difficulty decides (its [difficulty:] tag, else the request's).
    const difficulty = sub.difficulty ?? req.triage.difficulty ?? DEFAULT_DIFFICULTY;
    if (difficulty === 'routine') return false;   // a routine unverified result goes back to the lead as today
    if (stepIndex(sub.step) >= stepIndex('s5')) return false;   // decision 231: no blind retry from a strong (s5+) start
    if (this.ledger.listStepChanges({ requestId }).some(c => c.role === sub.role && c.slot === sub.slot && c.detail === 'unverified-retry')) return false;   // one retry per slot
    if (req.usedUsd >= req.budgetUsd) return false;   // no budget for a stronger worker
    const state = this.ledger.getSlots(requestId).find(x => x.role === sub.role && x.slot === sub.slot);
    const ups = state?.upCount ?? 0;
    if (ups >= MAX_STEP_UPS) return false;
    const from = state?.step ?? sub.step;
    const fable = this.#config.fableOptIn === true;
    // the next model's up-path cell (s3/s4 -> s5); at s5 with no next model (Fable off), effort up to s6.
    const to = modelJump(from, fable) ?? stepUp(from, fable);
    if (!to) return false;
    this.#raiseSlot(requestId, sub.role, sub.slot, to, ups + 1, at);
    this.ledger.addStepChange({ requestId, subtaskId: sub.id, role: sub.role, slot: sub.slot, from, to, reason: 'miss', detail: 'unverified-retry', at });
    this.ledger.updateSubtask(requestId, sub.id, { status: 'failed', verdict: 'fail_once', upCount: ups + 1 }, at);
    this.#log.info('unverified moderate/hard subtask: one retry on a stronger cell before handing back', { requestId, subtaskId: sub.id, difficulty, from, to });
    return true;
  }

  /**
   * Decision 230 (items 3, 4): while a moderate/hard subtask's one unverified retry is still PENDING — set up at the
   * stop (the slot raised, the subtask left failed) and not yet re-dispatched — these are the Agent-call values that
   * retry must use. Undefined when there is no pending retry (routine, already retried, or already re-dispatched).
   */
  #pendingUnverifiedRetry(requestId: string, sub: SubtaskRow): { step: LadderId; model: string; effort: string; subagentType: string } | undefined {
    if (sub.status !== 'failed' || sub.verdict !== 'fail_once') return undefined;
    if (!this.ledger.listStepChanges({ requestId }).some(c => c.subtaskId === sub.id && c.detail === 'unverified-retry')) return undefined;
    const slot = this.ledger.getSlots(requestId).find(x => x.role === sub.role && x.slot === sub.slot);
    const step = slot?.step ?? sub.step;
    const s = ladderStep(step);
    return { step, model: s.alias, effort: s.effort, subagentType: sub.agentType ?? `do-it-all-claude-code:${sub.role}` };
  }

  /** Spec 3.5: the step a slot now runs at after this subtask's miss, for the lead's next call. */
  #raisedNote(sub: SubtaskRow): string {
    const state = this.ledger.getSlots(sub.requestId).find(x => x.role === sub.role && x.slot === sub.slot);
    if (!state || state.step === sub.step) return '';
    const st = ladderStep(state.step);
    if (stepIndex(state.step) < stepIndex(sub.step)) {
      return ` The ${sub.role} slot ${sub.slot} now runs one step lower, at ${state.step} (model="${st.alias}", effort="${st.effort}"), after two easy results: its next subtask must use these values.`;
    }
    return ` The ${sub.role} slot ${sub.slot} now runs one step higher, at ${state.step} (model="${st.alias}", effort="${st.effort}"): a new attempt must use these values.`;
  }

  /** Moves an agent to another subtask of its request (the order-based pairing was wrong). */
  #rebind(agent: AgentRow, sub: SubtaskRow, by: string): void {
    const at = this.#at();
    this.#log.warn('pairing repaired', { agentId: agent.agentId, from: agent.subtaskId, to: sub.id, by });
    if (agent.subtaskId) this.ledger.unbindSubtaskAgent(sub.requestId, agent.subtaskId, agent.agentId, at);
    this.ledger.updateAgent(agent.agentId, { subtaskId: sub.id, role: sub.role, slot: sub.slot, step: sub.step, pairing: 'confirmed' });
    if (sub.agentId !== agent.agentId) this.ledger.updateSubtask(sub.requestId, sub.id, { agentId: agent.agentId }, at);
    this.#writeAgentFile(agent.agentId, agent.sessionId, sub);
  }

  #writeAgentFile(agentId: string, sessionId: string, sub: SubtaskRow): void {
    // Audit #10: the agent's own scope, so the guard needs no (session, tag) lookup once the pair is known.
    // Audit E16: `pairing` says how the pair was found. 'order' (start order only) can be wrong for foreground
    // calls that start out of order, so the guard prefers the transcript's tag while it says 'order'.
    const pairing = this.ledger.getAgent(agentId)?.pairing === 'confirmed' ? 'confirmed' : 'order';
    try {
      writeJsonAtomic(this.#home.agentFile(agentId), {
        sessionId, subtaskId: sub.id, role: sub.role, slot: sub.slot, step: sub.step, pairing, scope: scopeBody(sub.writeScope, sub.unscoped, sub.protectedGranted),
        // decision 175: while set, the relay sends this agent's file edits to the router (the test is run when it is written)
        ...(reproOpen(sub.repro) ? { repro: true } : {}),
      });
    } catch (e) {
      // the guard falls back to the transcript tag and the scope file
      this.#log.error('agent file not written', { agentId, subtask: sub.id, error: errorText(e) });
    }
  }

  // ------------------------------------------------------------------ subagent_stop

  /**
   * Every stop: the subagent's cost is read from its transcript (decision #4; spooled stops too, the file
   * outlives the agent). Router subagents on a live stop are also verified and may be blocked. Both run
   * outside the queue; the results are written back through it.
   */
  #subagentStop(ev: RouterEvent, ctx: Ctx): Outcome {
    const agentId = ev.agentId;
    if (!agentId) return NONE;
    let agent = this.ledger.getAgent(agentId);
    // Audit E16: the order-based pairing is checked against the subagent's own transcript before verify.
    if (agent && !ev.spooled && agent.pairing !== 'confirmed') agent = this.#pairByTag(agent, ev.agentTranscriptPath) ?? agent;
    const requestId = agent?.requestId ?? this.ledger.latestRequest(ev.sessionId)?.id ?? null;
    ctx.requestId = requestId;
    const managed = !!agent?.requestId && !!agent.subtaskId;
    const sub = managed ? this.ledger.getSubtask(agent!.requestId!, agent!.subtaskId!) : undefined;
    const cwd = ev.cwd ?? agent?.cwd ?? undefined;
    // Replayed after an outage: the agent is long gone, nothing to verify or block.
    const plan = !ev.spooled && agent && sub && cwd ? this.#planVerify(agent, sub, cwd) : undefined;
    // Decision 145: what the report says is read now, from the hook input, as tokens; its text is not kept.
    const judge = !ev.spooled && !!sub && isJudgeRole(sub.role);
    const reported = judge ? parseReportVerdict(ev.lastAssistantMessage) : undefined;
    if (!ev.spooled && sub && !judge && reportAsksForScope(ev.lastAssistantMessage, { allowed: sub.writeScope, unscoped: sub.unscoped })) {
      if (this.#scopeAsked.size >= 500) this.#scopeAsked.clear();
      this.#scopeAsked.add(agentId);
    } else this.#scopeAsked.delete(agentId);
    if (ev.spooled && agent) this.ledger.updateAgent(agentId, { stoppedAt: this.#at() });
    if (agent && ev.agentTranscriptPath) this.ledger.updateAgent(agentId, { transcriptPath: ev.agentTranscriptPath });
    // decision 192: from here this agent no longer edits; two writers that stop together must not wait for each other
    if (plan) this.#stopping.add(agentId);
    return {
      deferred: async () => {
        // decision 192: while another writer still changes the same shared tree, a build or a test would judge its
        // half-made changes too; only the scope is checked, and the last writer's stop runs the commands
        const busy = plan && sub && agent ? this.#writersStillRunning(agent, sub) : [];
        // verify first: by then Claude Code has written the subagent's last lines (measurement, decision 107 runs)
        // decision 175: the reproduction test runs first; when it still fails the verify commands are not run
        const rep = plan && sub && agent && !busy.length ? await this.#reproAtStop(agent, sub, plan, ev.lastAssistantMessage) : undefined;
        const signals = plan ? await this.#runPlan(plan, sub!, agent!, ev.agentTranscriptPath, rep?.check.signal?.ok === false || busy.length > 0) : undefined;
        if (busy.length && plan && signals) {
          plan.outcome = { ...plan.outcome, sharedBusy: busy };
          const scope = signals.find(x => x.kind === 'scope');
          if (scope) scope.detail = `${scope.detail ?? ''}; ${SHARED_BUSY_MARK}${busy.join(', ')}`;
        }
        if (rep?.check.signal && signals) signals.unshift(rep.check.signal);
        const changes = plan && sub && agent ? await this.#subtaskChanges(agent, plan) : undefined;   // decision 193
        await waitForQuiet(ev.agentTranscriptPath);
        const usage = await readTranscriptUsage(ev.agentTranscriptPath);
        return () => {
          this.#stopping.delete(agentId);   // a blocked stop goes on editing; a finished one has its stop time by now
          this.#recordTranscriptCost(ev, agentId, requestId, agent?.subtaskId ?? null, usage, managed);
          if (rep && sub) this.#saveReproAtStop(agentId, sub, rep);
          if (changes && sub) {
            try { this.ledger.updateSubtask(sub.requestId, sub.id, { changes }, this.#at()); }
            catch (e) { this.#log.error('subtask changes not recorded', { agentId, error: errorText(e) }); }
          }
          if (signals && plan) {
            const decision = this.#finishStop(ev, agentId, signals, plan);
            if (judge) this.#applyReportVerdict(agentId, reported);
            // a blocked stop goes on working: there is no result yet
            if (!decision.block) this.#leaveLeadNote(ev.sessionId, agentId);
            return decision;
          }
          if (ev.spooled && managed) this.#markUnverified(agentId);
          return NONE;
        };
      },
    };
  }

  #recordTranscriptCost(ev: RouterEvent, agentId: string, requestId: string | null, subtaskId: string | null, usage: TranscriptUsage, managed: boolean, extraNote?: string): void {
    try {
      const at = this.#at();
      const base = { requestId, subtaskId, agentId, source: 'transcript' as const, createdAt: at };
      let reason = usage.ok ? (usage.models.length ? '' : 'no assistant usage in the transcript') : usage.reason;
      if (reason && !managed && !ev.agentTranscriptPath) {
        this.#log.warn('subagent cost not recorded', { agentId, reason });   // an internal agent without a transcript path
        return;
      }
      // Audit #14: a model without a price is estimated on its own (its tokens at the step model's output
      // rate, an over-estimate); the priced models' exact cost stays next to it.
      const agentRow = this.ledger.getAgent(agentId);
      const fallbackModel = agentRow?.step ? ladderStep(agentRow.step).modelId : agentRow?.resolvedModel ?? MOST_EXPENSIVE_MODEL;
      const rows = usage.ok && usage.models.length
        ? usage.models.map(m => {
          const row = {
            ...base, modelId: m.modelId, calls: m.calls, inputTokens: m.inputTokens, outputTokens: m.outputTokens,
            cacheWriteTokens: m.cacheWriteTokens, cacheReadTokens: m.cacheReadTokens, usd: m.usd,
          };
          if (m.usd !== null) return row;
          const tokens = m.inputTokens + m.outputTokens + m.cacheWriteTokens + m.cacheReadTokens;
          const est = outputRateEstimate(fallbackModel, tokens);
          return est === null
            ? { ...row, note: `unknown: no price for model ${m.modelId}` }
            : { ...row, source: 'estimate' as const, usd: est, note: `estimated: model ${m.modelId} has no price; ${tokens} tokens at the ${fallbackModel} output rate` };
        })
        : [{ ...base, modelId: null, calls: 0, inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, usd: null, note: `unknown: ${reason}` }];
      if (!reason && rows.some(r => r.usd === null)) reason = 'model without a price';
      if (rows.some(r => r.source === 'estimate')) this.#log.warn('part of a subagent cost estimated: a model without a price', { agentId, requestId });
      if (extraNote) for (const r of rows) (r as { note?: string }).note = (r as { note?: string }).note ? `${(r as { note?: string }).note}; ${extraNote}` : extraNote;
      // Decision 84: an estimate from the task notification stays until a readable transcript replaces it.
      if (reason && this.ledger.agentCostState(agentId) === 'estimate') {
        this.#log.warn('subagent transcript unreadable: keeping the notification estimate', { agentId, requestId, reason });
        return;
      }
      this.ledger.replaceAgentCosts(agentId, rows);
      if (reason) this.#log.warn('subagent cost unknown: not counted in the budget until an estimate or the transcript arrives', { agentId, requestId, reason });
    } catch (e) {
      this.#log.error('transcript cost failed', { agentId, error: errorText(e) });
    }
  }

  /**
   * Decision 84: when a subagent's transcript could not give its cost (or has not been read yet), the task
   * notification's `<subagent_tokens>N` is priced as N output tokens of the step's model, the most expensive
   * rate, so the estimate errs high. A cost already known from the transcript is left alone.
   */
  #notificationEstimate(agentId: string, prompt: string, latest: RequestRow | undefined): void {
    try {
      const tokens = Number(/<subagent_tokens>\s*(\d+)\s*<\/subagent_tokens>/.exec(prompt)?.[1] ?? NaN);
      if (!Number.isFinite(tokens)) return;
      const state = this.ledger.agentCostState(agentId);
      if (state === 'actual') return;
      const agent = this.ledger.getAgent(agentId);
      const modelId = agent?.step ? ladderStep(agent.step).modelId : agent?.resolvedModel ?? null;
      const usd = modelId ? outputRateEstimate(modelId, tokens) : null;
      if (usd === null) {
        this.#log.warn('notification tokens without a priced model: cost stays unknown', { agentId, modelId, tokens });
        return;
      }
      const requestId = agent?.requestId ?? latest?.id ?? null;
      this.ledger.replaceAgentCosts(agentId, [{
        requestId, subtaskId: agent?.subtaskId ?? null, agentId, source: 'estimate', modelId, calls: 0,
        inputTokens: 0, outputTokens: tokens, cacheWriteTokens: 0, cacheReadTokens: 0, usd, createdAt: this.#at(),
        note: `estimated from notification tokens: ${tokens} subagent tokens at the ${modelId} output rate (no readable transcript${state === 'none' ? ' yet' : ''})`,
      }]);
      this.#log.warn('subagent cost estimated from the task notification', { agentId, requestId, tokens, usd });
    } catch (e) {
      this.#log.error('notification estimate failed', { error: errorText(e) });
    }
  }

  /** One line for the lead: the subtask's latest verification and cost, or undefined when no subtask is bound. */
  #subtaskResult(agentId: string): string | undefined {
    const agent = this.ledger.getAgent(agentId);
    if (!agent?.requestId || !agent.subtaskId) return undefined;
    const sub = this.ledger.getSubtask(agent.requestId, agent.subtaskId);
    if (!sub) return undefined;
    const st = ladderStep(sub.step);
    const head = `[do-it-all-claude-code] subtask ${sub.id} (${sub.role} @${sub.step}, model=${st.alias}, effort=${st.effort})`;
    const signals = this.ledger.listSignals(agent.requestId, sub.id).filter(x => x.agentId === agentId && x.attempt === agent.stopCount);
    const skipped = (x: { detail?: string | undefined }) => notRun(x.detail);
    // decision 178 (가): the test count goes with "test ok", so the lead sees what verify covered. One entry per
    // kind of check (checks.ts): two commands of a kind are not told as two checks with two answers.
    const checks = checksPhrase(checksByKind(signals));
    const testsRan = signals.some(x => x.kind === 'test' && x.ok && !skipped(x) && (x.testsPassed === undefined || x.testsPassed > 0));
    const scope = signals.find(x => x.kind === 'scope');
    const files = /(\d+) file\(s\) changed/.exec(scope?.detail ?? '')?.[1];
    // decision 178 (다): a concurrent writer's branch, which the lead merges (the skill's Integrate steps)
    const tree = agent.worktreeBranch ? `worktree, branch ${agent.worktreeBranch}: merge it`
      : agent.snapshot?.isolated === false ? 'working tree' : agent.snapshot?.isolated ? 'worktree' : undefined;
    const where = [files !== undefined ? `${files} file(s)` : undefined, tree].filter(Boolean).join(', ');
    const state = this.ledger.agentCostState(agentId);
    const { usd, partlyEstimated: partly } = this.ledger.agentCostUsd(agentId);   // proxy rows first (decision 130)
    const cost = state === 'actual' ? (partly ? `cost ~$${usd.toFixed(4)} (partly estimated)` : `cost $${usd.toFixed(4)}`)
      : state === 'estimate' ? `cost ~$${usd.toFixed(4)} (estimated)` : state === 'unknown' ? 'cost unknown' : '';
    const tail = `${where ? ` (${where})` : ''}${cost ? `; ${cost}` : ''}`;
    const firstFailure = signals.find(x => !x.ok)?.detail?.split('\n')[0]?.slice(0, 200);
    switch (sub.status) {
      case 'passed':
        // decision 192: its own stop checked the scope only; it passed with the verify of the last writer of its work tree
        if (signals.some(x => x.kind === 'scope' && x.detail?.includes(SHARED_BUSY_MARK))) {
          return `${head}: passed with the last writer of its work tree — the build and tests ran once, on all their changes together${tail} (already verified by the router: do not re-run the test suite).`
            + this.#passedNote(agent.requestId, sub, agentId) + leadNote(sub.repro);
        }
        // Decision 87: tell the lead not to spend a turn re-running what the router already ran. Decision 178 (가): a
        // lead re-ran a whole suite (407 s) after a passing verify; when verify ran no tests, a targeted run is enough.
        // Decision 219: a subtask that changed no file (a reviewer) has no changed code to test, and a lead told to
        // run "those tests" spent a turn on the coder's tests the router had already run.
        return `${head}: verify passed — ${checks || 'no checks configured'}${tail} (${testsRan
          ? 'already verified by the router: do not re-run the test suite'
          : files === '0' ? 'it changed no files, so there is nothing to test'
          : 'verify ran no tests for this change; the router has nothing more to check here — do not run tests of your own'}).`
          + this.#changedStat(sub) + this.#passedNote(agent.requestId, sub, agentId) + leadNote(sub.repro);
      case 'failed': {
        // decision 230 (item 3): a moderate/hard subtask that could not be verified has one stronger attempt set up.
        const retry = this.#pendingUnverifiedRetry(agent.requestId, sub);
        if (retry) {
          return `${head}: it could not be verified here (verify did not run). Because this is a ${sub.difficulty ?? 'moderate or hard'} subtask, the router set up one stronger attempt: its slot now runs at ${retry.step} (model="${retry.model}", effort="${retry.effort}"). Dispatch subtask ${sub.id} again now with these values and the SAME scope (not a narrower one) before you accept it; the previous attempt's changes stay in the tree as a starting point to build on, not to review. Do not tell the user it is done until that attempt has finished${tail}.`;
        }
        if (sub.verdict === 'rejected') {
          return `${head}: its result was reported as wrong (review by ${sub.review?.by ?? 'the lead'})${tail}.` + this.#afterFailure(sub, 'what was wrong');
        }
        if (!signals.length) {
          return `${head}: the subagent ended with an error before it finished; verify did not run${tail}. Decide: dispatch a new attempt or report to the user.`;
        }
        return `${head}: verify failed again after one fix attempt (miss) — ${checks}${firstFailure ? `. First failure: ${firstFailure}` : ''}${tail}.`
          + this.#sharedTreeNote(sub) + this.#afterFailure(sub, 'what failed');
      }
      case 'hitl': {
        if (sub.verdict === 'held') {
          const busy = signals.map(x => (x.detail ?? '').split(SHARED_BUSY_MARK)[1]).find(Boolean);
          if (busy) {   // decision 192
            return `${head}: scope ok, not verified on its own${tail}: subtask ${busy} was still changing files in the same work tree, so the build and tests wait for the last of them. Its result counts when that verify passes; do not re-run the checks yourself before then.`;
          }
          if (signals.some(x => x.detail?.includes(`: held, ${BASH_NOT_FOUND}`))) {
            return `${head}: verify held: ${BASH_NOT_FOUND}; the verify commands did not run${tail}. Tell the user.`;
          }
          const files = signals.map(x => /: held, (.+?) changed since the subtask started/.exec(x.detail ?? '')?.[1]).find(Boolean);
          return `${head}: verify held: ${files ?? 'its inputs'} changed; ask the user to confirm before running${tail}.`;
        }
        if (sub.verdict === 'unverified') {
          const env = signals.filter(isEnvFailure).map(x => (x.detail ?? '').split('; verify cannot run')[0]);
          if (env.length) {
            return `${head}: verify could not run in this environment (${env.join('; ')}); this is not counted as a failure${tail}. The router could not verify the result here: do not write or run checks of your own.${this.#changedStat(sub)} Tell the user what was changed and that it was not tested here.`;
          }
          // decision 212
          const stuck = signals.filter(isNotStarted).map(x => (x.detail ?? '').split('\n')[0]!.slice(0, 300));
          if (stuck.length) {
            const base = `${head}: verify could not start the tests, before and after one fix attempt (${stuck.join('; ')}). The error is in no file this subtask changed, so it is not counted as a failure and the ${sub.role} slot keeps its step${tail}.`;
            // decision 231 (item 8): when the report names a real cause OUTSIDE this subtask's scope, do not tell the
            // lead to drop it — offer the scope widening and one more dispatch; otherwise it is left to the user, untested.
            return base + (this.#scopeAsked.has(agentId)
              ? ` Its report names a cause outside this subtask's scope: to pursue it, call ${ROUTER_TOOL_PREFIX}router_request_scope to grant that path, then dispatch subtask ${sub.id} once more with the same scope. Do not try to repair the test setup.`
              : ` Do not dispatch the subtask again for this and do not try to repair the test setup.${this.#changedStat(sub)} Tell the user what was changed and that the tests could not be run here.`);
          }
          return `${head}: verify did not run (router was offline)${tail}. The router could not verify the result here: do not write or run checks of your own.${this.#changedStat(sub)} Tell the user what was changed and that it was not tested here.`;
        }
        if (sub.verdict === 'no_changes') {   // decision 145
          return `${head}: the ${sub.role} changed no file in its scope; verify ran on an unchanged tree, so this is not a pass${tail}.`
            + ' Read its report: if the work is missing, dispatch a new attempt or reject it with router_report_result, and do not make the change yourself; if nothing needed changing, say so to the user.';
        }
        if (sub.verdict === 'rejected') {
          return `${head}: its result was reported as wrong and the slot has no raise left (${MAX_STEP_UPS} step-ups or the top step)${tail}. Ask the user how to continue (spec 3.5).`;
        }
        if (sub.verdict === 'miss') {
          return `${head}: verify failed again at step ${sub.step} after ${MAX_STEP_UPS} step-ups — ${checks}${tail}.${this.#sharedTreeNote(sub)} Ask the user how to continue (spec 3.5).`;
        }
        return `${head}: needs the user's decision before it can continue${tail}.`;
      }
      case 'cancelled':
        return `${head}: the subagent was stopped before it finished; verify did not run${tail}. Its slot is free; dispatch it again if it is still needed.`;
      default:
        // Decision 234 (item 2): never send the lead to run the checks itself. A fail_once reaching here was
        // blocked once and has not come back with a fix; report what the router already found and keep the checks
        // the router's. (The notification path finalizes such a subtask, so this is a safety net.)
        return sub.verdict === 'fail_once'
          ? `${head}: verify failed once here and the subagent did not come back to fix it${firstFailure ? ` (${firstFailure})` : ''}${tail}. The router checked it — do not run the tests yourself; dispatch a fresh attempt or report to the user.`
          : `${head}: the subagent has no verifiable result yet (status ${sub.status})${tail}. Do not run the tests yourself; wait for its result or dispatch a fresh attempt.`;
    }
  }

  #planVerify(agent: AgentRow, sub: SubtaskRow, cwd: string): VerifyPlan {
    const root = agent.snapshot?.root;
    // Audit #6: a sibling's scope excuses a change in the shared tree only if that sibling could have made
    // it: it has an explicit scope (not the whole repo), a role that writes, and it ran at the same time.
    const now = this.#at();
    const overlaps = (a: AgentRow) => a.startedAt <= now && (a.stoppedAt ?? now) >= agent.startedAt;
    const shared = root
      ? this.ledger.listAgents(agent.requestId!)
        .filter(a => a.agentId !== agent.agentId && a.subtaskId && a.snapshot?.root === root && overlaps(a))
        .map(a => this.ledger.getSubtask(agent.requestId!, a.subtaskId!))
        .filter((s): s is SubtaskRow => !!s && !s.unscoped && this.#roleWrites(s.role))
        .flatMap(s => s.writeScope)
      : [];
    return {
      cwd, ...(root ? { root } : {}), commands: [], secrets: this.#secrets, signal: this.#abort.signal,
      env: verifyEnv(this.#agentEnv.get(agent.agentId)),   // decision 142: values from memory (gone after a daemon restart)
      commandTimeoutMs: this.#verify.commandTimeoutMs, totalTimeoutMs: this.#verify.totalTimeoutMs,
      ...(this.#verify.shell ? { shell: this.#verify.shell } : {}),
      scope: {
        allowed: sub.writeScope, protected: scopeFileBody([], false).protected, unscoped: sub.unscoped,
        ...(sub.protectedGranted.length ? { protectedGranted: sub.protectedGranted } : {}),   // decision 129
        snapshot: agent.snapshot, ...(shared.length ? { sharedAllowed: [...new Set(shared)] } : {}),
      },
    };
  }

  /**
   * Decision 192: the other writers of the request that are still running in the same shared work tree (the user's
   * checkout, not a work tree of their own). Empty for a reader, an isolated tree, or when nobody else writes.
   */
  readonly #stopping = new Set<string>();   // agents whose stop is being verified: they have stopped editing
  #writersStillRunning(agent: AgentRow, sub: SubtaskRow): string[] {
    const root = agent.snapshot?.root;
    if (!root || agent.snapshot?.isolated !== false || !agent.requestId || !this.#roleWrites(sub.role)) return [];
    const ids = this.ledger.listAgents(agent.requestId)
      .filter(a => a.agentId !== agent.agentId && !!a.subtaskId && a.subtaskId !== sub.id && !a.stoppedAt && !this.#stopping.has(a.agentId)
        && a.snapshot?.root === root && a.snapshot.isolated === false)
      .filter(a => { const s = this.ledger.getSubtask(agent.requestId!, a.subtaskId!); return !!s && (s.status === 'running' || s.status === 'pending') && this.#roleWrites(s.role); })
      .map(a => a.subtaskId!);
    return [...new Set(ids)].sort();
  }

  /** Decision 192: the subtasks of a request whose verify waited for the other writers of a shared tree, and what they changed. */
  #heldForSharedTree(requestId: string, except: string): SubtaskRow[] {
    return this.ledger.listSubtasks(requestId).filter(s => s.id !== except && s.status === 'hitl' && s.verdict === 'held'
      && this.ledger.listSignals(requestId, s.id).some(x => x.kind === 'scope' && x.detail?.includes(SHARED_BUSY_MARK)));
  }

  /** Decision 192: for a failed verify in a shared tree, the subtasks whose changes it also saw. */
  #sharedTreeNote(sub: SubtaskRow): string {
    const held = this.#heldForSharedTree(sub.requestId, sub.id);
    if (!held.length) return '';
    const list = held.map(s => {
      const files = s.changes?.files.map(f => f.path) ?? [];
      return `${s.id}${files.length ? ` (${files.slice(0, 5).join(', ')}${files.length > 5 ? `, and ${files.length - 5} more` : ''})` : ''}`;
    }).join('; ');
    return ` This verify ran on the shared work tree and also saw the changes of subtask${held.length === 1 ? '' : 's'} ${list}, which were not verified on their own: the failure may come from them.`;
  }

  /** Decision 193: the files the subtask changed, with line counts against its start commit, for the Work tab. Undefined: not known. */
  async #subtaskChanges(agent: AgentRow, plan: VerifyPlan): Promise<SubtaskChanges | undefined> {
    const snap = agent.snapshot;
    if (!snap?.root || !plan.scope) return undefined;
    try {
      const changed = await subagentChanges(plan.cwd, plan.scope);
      if (!changed) return undefined;
      // in a tree other writers share, a file inside one of their scopes and outside this one's is theirs
      const { allowed, sharedAllowed = [], unscoped } = plan.scope;
      const mine = sharedAllowed.length ? changed.filter(f => unscoped || matchesScope(f, allowed) || !matchesScope(f, sharedAllowed)) : changed;
      return await subtaskFileChanges(snap.root, snap.head, mine, new Set(Object.keys(snap.dirty ?? {})));
    } catch (e) {
      this.#log.warn('subtask changes not read', { agentId: agent.agentId, error: errorText(e) });
      return undefined;
    }
  }

  async #runPlan(plan: VerifyPlan, sub: SubtaskRow, agent: AgentRow, transcript: string | undefined, scopeOnly = false): Promise<VerifySignal[]> {
    try {
      const root = agent.snapshot?.root;
      const baseRef = agent.snapshot?.head;
      // Audit #9: in the user's checkout, out-of-scope changes count only when this subagent's edit tools made them.
      if (plan.scope && root && agent.snapshot?.isolated === false) {
        const edited = await readEditedPaths(transcript, root);
        if (edited) plan.scope.editedPaths = edited;
      }
      if (!scopeOnly) plan.commands = await this.#verifyCommands(sub, agent, plan.cwd);
      return await runVerify(plan);
    } catch (e) {
      return [{ kind: 'tool_error', ok: false, detail: `verification could not run: ${tailText(errorText(e), 500, this.#secrets)}` }];
    }
  }

  async #verifyCommands(sub: SubtaskRow, agent: AgentRow, cwd: string): Promise<VerifyCommand[]> {
    const root = agent.snapshot?.root;
    const baseRef = agent.snapshot?.head;
    const src = { role: sub.role, cwd, ...(root ? { repoRoot: root } : {}), ...(baseRef ? { baseRef } : {}) };
    if (this.#verify.resolveCommands) return this.#verify.resolveCommands(src);
    const r = await resolveVerifyCommands({ ...src, ...(this.#config.pluginDir ? { pluginDir: this.#config.pluginDir } : {}), readRole: role => { try { return this.#roleText(role); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw e; } } });
    if (r.warning) this.#log.warn('verify source', { subtaskId: sub.id, warning: r.warning });
    return r.commands;
  }

  #finishStop(ev: RouterEvent, agentId: string, signals: VerifySignal[], plan: VerifyPlan): RouterDecision {
    const ctx: Ctx = { requestId: null };
    try {
      if (this.#abort.signal.aborted) return NONE;
      const agent = this.ledger.getAgent(agentId);
      if (!agent || !agent.requestId || !agent.subtaskId) return NONE;
      ctx.requestId = agent.requestId;
      const sub = this.ledger.getSubtask(agent.requestId, agent.subtaskId);
      if (!sub) return NONE;
      const at = this.#at();
      const attempt = agent.stopCount + 1;
      this.ledger.insertSignals({ requestId: agent.requestId, subtaskId: sub.id, agentId, attempt, at }, signals);
      if (signals.some(x => x.kind === 'scope' && x.detail?.startsWith('no start snapshot'))) {
        this.#log.warn('scope check without a start snapshot: uncommitted changes are reported, not failed', { agentId, subtaskId: sub.id });
      }
      const outcome = plan.outcome ?? {};
      // Audit #9: what the verify commands wrote is not the subagent's on the next stop.
      if (outcome.artifacts && agent.snapshot) {
        this.ledger.updateAgent(agentId, { snapshot: { ...agent.snapshot, artifacts: { ...agent.snapshot.artifacts, ...outcome.artifacts } } });
      }
      if (outcome.gitBlocked) this.#log.warn('git metadata or attributes changed during the subtask: git and verify were not run', { agentId, subtaskId: sub.id });
      // Decision 91: the verify inputs changed, so the commands were held; neither pass nor miss, the user decides.
      const scopeFailed = signals.some(x => x.kind === 'scope' && !x.ok);
      // Decision 98: no bash to run the commands in: held the same way, the user decides.
      if ((outcome.held || outcome.noShell) && !scopeFailed) {
        this.ledger.updateAgent(agentId, { stopCount: attempt, stoppedAt: at });
        this.ledger.updateSubtask(agent.requestId, sub.id, { status: 'hitl', verdict: 'held' }, at);
        if (outcome.noShell) this.#log.warn('verify held: no bash to run the commands in', { agentId, subtaskId: sub.id });
        else this.#log.warn('verify held: its inputs changed during the subtask', { agentId, subtaskId: sub.id, files: outcome.held });
        return NONE;
      }
      // Decision 192: other writers still change the same shared tree: the scope was checked, the commands wait for
      // the last of them. Neither pass nor miss; it passes when that last verify does.
      if (outcome.sharedBusy?.length && !scopeFailed) {
        this.ledger.updateAgent(agentId, { stopCount: attempt, stoppedAt: at });
        this.ledger.updateSubtask(agent.requestId, sub.id, { status: 'hitl', verdict: 'held' }, at);
        this.#log.info('verify held: other writers still change the same work tree', { agentId, subtaskId: sub.id, running: outcome.sharedBusy });
        return NONE;
      }
      // Decision 122: a check that could not run here (a tool is missing) is not the subagent's failure.
      const failed = signals.filter(x => !x.ok && !isEnvFailure(x));
      if (!failed.length && signals.some(isEnvFailure)) {
        this.ledger.updateAgent(agentId, { stopCount: attempt, stoppedAt: at });
        // decision 230 (item 3): one retry on a stronger cell for a moderate/hard subtask before an unverified hand-back.
        if (this.#unverifiedRetry(agent.requestId, sub, at)) return NONE;
        this.ledger.updateSubtask(agent.requestId, sub.id, { status: 'hitl', verdict: 'unverified' }, at);
        this.#log.warn('verify could not run in this environment: subtask left unverified', { agentId, subtaskId: sub.id, commands: outcome.envMissing });
        return NONE;
      }
      if (!failed.length) {
        this.ledger.updateAgent(agentId, { stopCount: attempt, stoppedAt: at });
        // decision 145: a writer that changed no file in its scope did not do the work; neither pass nor miss
        const noChanges = WRITER_ROLES.has(sub.role) && changedInScope(signals) === 0;
        this.ledger.updateSubtask(agent.requestId, sub.id, noChanges ? { status: 'hitl', verdict: 'no_changes' } : { status: 'passed', verdict: 'meet' }, at);
        if (noChanges) this.#log.info('writer subtask changed nothing in its scope', { agentId, subtaskId: sub.id, role: sub.role });
        // decision 192: this verify ran on the whole shared tree, so it also covers the writers whose own verify waited
        else if (agent.snapshot?.isolated === false && !this.#writersStillRunning(agent, sub).length) {
          for (const h of this.#heldForSharedTree(agent.requestId, sub.id)) {
            this.ledger.updateSubtask(agent.requestId, h.id, { status: 'passed', verdict: 'meet' }, at);
            this.#log.info('held subtask passed with the last writer of its work tree', { requestId: agent.requestId, subtaskId: h.id, verifiedWith: sub.id });
            this.#leaveLeadNote(ev.sessionId, h.agentId);   // the lead was told "held": now it passed
          }
        }
        return NONE;
      }
      const fails = agent.failCount + 1;
      // Decision 234 (item 4), superseding decision 212's two-attempt flow: tests that did not start, by an error
      // in no file this subtask changed (isNotStarted is set only then — verify.ts), do not get a worker fix-bounce.
      // A fix cannot make them start, and bouncing the worker to try cost 1–2 turns per run. Finalize unverified on
      // the FIRST stop and tell the lead directly; the slot keeps its step. Decision 230's one stronger retry for a
      // moderate/hard subtask still applies. An error in a file it changed is an ordinary failure, bounced below.
      if (failed.every(isNotStarted)) {
        this.ledger.updateAgent(agentId, { stopCount: attempt, failCount: fails, stoppedAt: at });
        if (this.#unverifiedRetry(agent.requestId, sub, at)) return NONE;
        this.ledger.updateSubtask(agent.requestId, sub.id, { status: 'hitl', verdict: 'unverified' }, at);
        this.#log.warn('tests did not start (error outside the subtask\'s changes): left unverified without a fix bounce', { agentId, subtaskId: sub.id, step: sub.step });
        return NONE;
      }
      if (fails === 1 && ev.stopHookActive !== true) {
        this.ledger.updateAgent(agentId, { stopCount: attempt, failCount: fails });
        this.ledger.updateSubtask(agent.requestId, sub.id, { verdict: 'fail_once' }, at);
        return { block: { reason: blockReason(sub.id, failed, agent.snapshot?.isolated === false) } };
      }
      this.ledger.updateAgent(agentId, { stopCount: attempt, failCount: fails, stoppedAt: at });
      this.#stepUpAfterMiss(agent.requestId, sub, at);
      return NONE;
    } catch (e) {
      this.#log.error('subagent_stop finish failed', { agentId, error: errorText(e) });
      return NONE;
    }
  }

  /** Decision 89: a router subagent's stop replayed from the spool was never verified; the lead is told. */
  #markUnverified(agentId: string): void {
    const agent = this.ledger.getAgent(agentId);
    if (!agent?.requestId || !agent.subtaskId) return;
    const sub = this.ledger.getSubtask(agent.requestId, agent.subtaskId);
    if (!sub || (sub.status !== 'pending' && sub.status !== 'running')) return;
    this.ledger.updateSubtask(agent.requestId, sub.id, { status: 'hitl', verdict: 'unverified' }, this.#at());
    this.#log.warn('router subagent finished while the router was offline: not verified', { agentId, subtaskId: sub.id });
  }

  // ------------------------------------------------------------------ post_tool_use (Agent)

  /**
   * Decision 145: an edit the lead made itself (no agent id) after the request's first dispatch. The request
   * then closes as 'lead_takeover', not 'delegated', and stays out of the auto-release arms.
   */
  #leadEdit(ev: RouterEvent, ctx: Ctx): RouterDecision {
    const req = this.ledger.latestRequest(ev.sessionId);
    ctx.requestId = req?.id ?? null;
    if (!req || req.status === 'closed' || !this.ledger.listSubtasks(req.id).length) return NONE;
    const input = obj(ev.toolInput);
    this.ledger.addLeadEdit(req.id, str(input.file_path) ?? str(input.notebook_path) ?? null);
    return NONE;
  }

  #postToolUse(ev: RouterEvent, ctx: Ctx): Outcome {
    if (!ev.agentId && EDIT_TOOLS.has(ev.toolName ?? '')) return this.#leadEdit(ev, ctx);   // decision 145
    if (ev.agentId && EDIT_TOOLS.has(ev.toolName ?? '')) return this.#reproOnEdit(ev, ctx);   // decision 175
    if (ev.agentId || !isAgentTool(ev.toolName)) {
      ctx.requestId = this.ledger.latestRequest(ev.sessionId)?.id ?? null;
      return NONE;
    }
    const resp = obj(ev.toolResponse);
    const input = obj(ev.toolInput);
    const agentId = str(resp.agentId);
    const tag = parseTag(str(resp.prompt) ?? str(input.prompt));
    const at = this.#at();
    let agent = agentId ? this.ledger.getAgent(agentId) : undefined;
    const requestId = agent?.requestId ?? this.ledger.latestRequest(ev.sessionId)?.id ?? null;
    ctx.requestId = requestId;
    if (managedRole(str(input.subagent_type)) === undefined && !agent?.subtaskId) {
      if (agent && str(resp.resolvedModel)) this.ledger.updateAgent(agent.agentId, { resolvedModel: str(resp.resolvedModel)! });   // for a notification estimate
      this.#recordUsage(resp, requestId, null, agentId ?? null, at);
      return NONE;
    }
    // Confirm (or repair) the order-based pairing with the tag the result carries.
    const sub = tag && requestId ? this.ledger.getSubtask(requestId, tag) : undefined;
    if (agentId && sub) {
      if (!agent) {
        this.ledger.insertAgent({
          agentId, sessionId: ev.sessionId, requestId, subtaskId: sub.id, agentType: str(resp.agentType) ?? sub.agentType,
          role: sub.role, slot: sub.slot, step: sub.step, cwd: null, snapshot: null, pairing: 'confirmed', startedAt: at,
        });
        this.#writeAgentFile(agentId, ev.sessionId, sub);   // the guard needs it before the subagent's first tool call
      } else if (agent.subtaskId !== sub.id) {
        this.#rebind(agent, sub, 'Agent result');
      } else {
        this.ledger.updateAgent(agentId, { pairing: 'confirmed' });
      }
      if (sub.agentId !== agentId) this.ledger.updateSubtask(requestId!, sub.id, { agentId }, at);
      agent = this.ledger.getAgent(agentId);
    }
    if (agentId) {
      this.ledger.updateAgent(agentId, {
        ...(str(resp.resolvedModel) ? { resolvedModel: str(resp.resolvedModel)! } : {}),
        ...(str(resp.worktreeBranch) ? { worktreeBranch: str(resp.worktreeBranch)! } : {}),
        ...(str(resp.worktreePath) ? { worktreePath: str(resp.worktreePath)! } : {}),
      });
    }
    this.#recordUsage(resp, requestId, sub?.id ?? agent?.subtaskId ?? null, agentId ?? null, at);
    return NONE;
  }

  /**
   * PostToolUse(Agent) usage covers the last API call only (and is absent for async runs): kept as an
   * 'agent_result' row to cross-check the transcript cost, never added to usedUsd (decision #4).
   */
  #recordUsage(resp: Record<string, unknown>, requestId: string | null, subtaskId: string | null, agentId: string | null, at: string): void {
    const usage = resp.usage;
    if (!usage || typeof usage !== 'object') return;
    const u = usage as Usage;
    const modelId = str(resp.resolvedModel) ?? null;
    const usd = modelId ? costUsd(modelId, u) : null;
    this.ledger.addCost({
      requestId, subtaskId, agentId, source: 'agent_result', modelId, calls: 1,
      inputTokens: u.input_tokens ?? 0, outputTokens: u.output_tokens ?? 0,
      cacheWriteTokens: u.cache_creation_input_tokens ?? 0, cacheReadTokens: u.cache_read_input_tokens ?? 0,
      usd, createdAt: at,
    });
  }

  // ------------------------------------------------------------------ reproduce first (decisions 175, 177, 179)

  #reproAtDispatch(req: RequestRow, tag: ReproTag | undefined, scope: string[], unscoped: boolean): ReproRecord {
    const observe = reproMode(this.#config) === 'observe' ? { observe: true } : {};
    if (tag?.ok) return tag.required ? { required: true, by: 'lead', state: 'pending', ...observe } : { required: false, by: 'lead', ...(tag.reason ? { reason: tag.reason } : {}) };
    const d = defaultRepro(req.triage.taskType, scope, unscoped);
    return d.required ? { required: true, by: 'router', state: 'pending', ...observe } : { required: false, by: 'router', ...(d.reason ? { reason: d.reason } : {}) };
  }

  /** The coder of a subtask that must reproduce is told so when it starts (a replayed start tells nobody). */
  #reproStart(sub: SubtaskRow, ev: RouterEvent): RouterDecision {
    return !ev.spooled && sub.repro?.required && sub.repro.state === 'pending' ? { context: REPRO_START_NOTE } : NONE;
  }

  async #reproTemplates(agent: AgentRow, subtaskId: string): Promise<readonly ReproTemplate[]> {
    if (this.#verify.reproTemplates) return this.#verify.reproTemplates;
    const r = await resolveReproTemplates(agent.snapshot!.root, agent.snapshot!.head);
    if (r.warning) this.#log.warn('repro source', { subtaskId, warning: r.warning });
    return r.templates;
  }

  /** Runs `fn` and returns what it wrote in the work tree (caches, build output), so that is not counted as the subagent's change. */
  async #withArtifacts<T>(agent: AgentRow, fn: () => Promise<T>): Promise<{ value: T; artifacts: Record<string, string> }> {
    const snap = agent.snapshot!;
    const state = async () => {
      const m: Record<string, string> = {};
      try { for (const f of await changedFiles(snap.root, snap.head)) m[f] = fileFingerprint(snap.root, f); } catch { /* without it the scope check is only stricter */ }
      return m;
    };
    const before = await state();
    const value = await fn();
    const after = await state();
    const artifacts: Record<string, string> = {};
    for (const [f, now] of Object.entries(after)) if (before[f] !== now) artifacts[f] = now;
    for (const f of Object.keys(before)) if (!(f in after)) artifacts[f] = fileFingerprint(snap.root, f);
    return { value, artifacts };
  }

  #addArtifacts(agentId: string, artifacts: Record<string, string>): void {
    const agent = this.ledger.getAgent(agentId);
    if (!agent?.snapshot || !Object.keys(artifacts).length) return;
    this.ledger.updateAgent(agentId, { snapshot: { ...agent.snapshot, artifacts: { ...agent.snapshot.artifacts, ...artifacts } } });
  }

  /**
   * A coder saved a file while its subtask still has to show a failing test. A test file saved while nothing
   * but tests changed is run where it is (the tree is the start state plus the test), and the coder is told
   * what the router saw. The run is outside the session queue; its result is written back through it.
   */
  #reproOnEdit(ev: RouterEvent, ctx: Ctx): Outcome {
    const agent = this.ledger.getAgent(ev.agentId!);
    ctx.requestId = agent?.requestId ?? this.ledger.latestRequest(ev.sessionId)?.id ?? null;
    if (ev.spooled || !agent?.requestId || !agent.subtaskId || !agent.snapshot || reproMode(this.#config) === 'off') return NONE;
    const sub = this.ledger.getSubtask(agent.requestId, agent.subtaskId);
    const rec = sub?.repro;
    if (!sub || !rec || !reproOpen(rec)) return NONE;
    const root = agent.snapshot.root;
    const cwd = ev.cwd ?? agent.cwd ?? root;
    const input = obj(ev.toolInput);
    const file = str(input.file_path) ?? str(input.notebook_path);
    const rel = file ? treePath(root, cwd, file) : undefined;
    if (!rel) return NONE;
    const known = rec.files?.[rel];
    if (!known && !isTestFile(rel)) return NONE;
    const plan = this.#planVerify(agent, sub, cwd);
    const agentId = agent.agentId;
    const head = `[do-it-all-claude-code] reproduction for subtask ${sub.id}:`;
    /** Applies a change to the subtask's current record (another run may have finished meanwhile). */
    const done = (change: ((now: ReproRecord) => ReproRecord) | undefined, context?: string, artifacts?: Record<string, string>) => (): RouterDecision => {
      try {
        const cur = this.ledger.getSubtask(sub.requestId, sub.id);
        if (change && cur?.repro && cur.agentId === agentId) {
          const next = change(cur.repro);
          this.ledger.updateSubtask(sub.requestId, sub.id, { repro: next }, this.#at());
          if (!reproOpen(next)) this.#writeAgentFile(agentId, agent.sessionId, { ...cur, repro: next });
        }
        if (artifacts) this.#addArtifacts(agentId, artifacts);
      } catch (e) {
        this.#log.error('repro record failed', { agentId, error: errorText(e) });
      }
      return context ? { context } : NONE;
    };
    return {
      deferred: async () => {
        try {
          const changed = await subagentChanges(plan.cwd, plan.scope!);
          if (!changed) return done(undefined);
          const other = changed.filter(f => !isTestSupport(f));
          // Writers with disjoint scopes may share one tree (decision 103): a change in another writer's scope is not
          // this coder's, but the tree is then not "start state plus the test", so nothing is run.
          const theirs = this.ledger.listAgents(sub.requestId)
            .filter(a => a.agentId !== agentId && a.subtaskId && a.subtaskId !== sub.id && a.snapshot?.root === root)
            .map(a => this.ledger.getSubtask(sub.requestId, a.subtaskId!))
            .filter((s): s is SubtaskRow => !!s && !s.unscoped)
            .flatMap(s => s.writeScope);
          const foreign = theirs.length ? other.filter(f => matchesScope(f, theirs) && (sub.unscoped || !matchesScope(f, sub.writeScope))) : [];
          if (foreign.length && foreign.length === other.length && !known) {
            if (rec.state !== 'pending') return done(undefined);
            return done(now => (now.state === 'pending' ? { ...now, state: 'unconfirmed', reason: 'shared-tree' } : now),
              `${head} another subtask is changing files in this work tree (${foreign.slice(0, 3).join(', ')}), so the router cannot run ${rel} against the unchanged code. It is recorded as unconfirmed; go on.`);
          }
          if (other.length) {
            if (known) {
              if (fileFingerprint(root, rel) === known.fingerprint) return done(undefined);
              return done(undefined, `${head} ${rel} was seen failing on the unchanged code and has now been edited. The router can only count it if it is the same file: restore it and put further tests in another file, or say why in "Remaining issues".`);
            }
            if (rec.state !== 'pending') return done(undefined);
            return done(now => (now.state === 'pending' ? { ...now, state: 'unconfirmed', reason: 'changed-first' } : now),
              `${head} other files were changed before a test was seen failing (${other.slice(0, 3).join(', ')}), so the router cannot show that ${rel} fails without your change. It is recorded as unconfirmed; go on.`);
          }
          if ((rec.runs ?? 0) >= MAX_REPRO_RUNS) return done(undefined, `${head} the router ran reproduction tests ${MAX_REPRO_RUNS} times for this subtask and does not run ${rel} again. Go on with the change.`);
          if (!known && Object.keys(rec.files ?? {}).length >= MAX_REPRO_FILES) return done(undefined);
          const template = pickTemplate(await this.#reproTemplates(agent, sub.id), root, rel);
          if (!template) {
            return done(now => (now.state === 'pending' ? { ...now, reason: 'no-tests' } : now),
              `${head} the router has no test command for ${rel} in this project, so it cannot run it. Go on with the change and write "Repro: none (no-tests)" in your report.`);
          }
          // an install step that is still due (decision 86) would make every test fail to load
          const due = (await this.#verifyCommands(sub, agent, plan.cwd)).filter(c => c.ifMissing !== undefined && existsInTree(root, c.ifMissing) === false
            && (c.ifExists === undefined || existsInTree(root, c.ifExists) === true));
          if (due.length) {
            return done(undefined, `${head} the dependencies are not installed (${due.map(c => c.ifMissing).join(', ')} missing), so the router did not run ${rel}. Install them (${due.map(c => c.command).join('; ')}), then save ${rel} once more before you change any other file.`);
          }
          const { value: run, artifacts } = await this.#withArtifacts(agent, () => runRepro({
            root, rel, template, ...(plan.env ? { env: plan.env } : {}), ...(plan.shell ? { shell: plan.shell } : {}), signal: this.#abort.signal, secrets: this.#secrets,
          }));
          const fingerprint = fileFingerprint(root, rel);
          this.#log.info('reproduction run', { agentId, subtaskId: sub.id, file: rel, result: run.outcome.result, exitCode: run.exitCode, durationMs: run.durationMs });
          return done(now => {
            const files = { ...now.files };
            if (run.outcome.result === 'failed') files[rel] = { fingerprint, kind: run.outcome.kind, ...(run.outcome.failed !== undefined ? { failed: run.outcome.failed } : {}) };
            else delete files[rel];
            const any = Object.keys(files).length > 0;
            const { reason: _was, ...rest } = now;
            return {
              ...rest, state: any ? 'confirmed' : 'pending', files, runs: (now.runs ?? 0) + 1,
              ...(!any && run.outcome.result === 'passed' ? { reason: 'cannot-reproduce' } : !any && run.outcome.result === 'not-checked' ? { reason: `not-checked: ${run.outcome.why}`.slice(0, 120) } : {}),
            };
          }, editNote(sub.id, rel, run), artifacts);
        } catch (e) {
          this.#log.error('reproduction run failed', { agentId, error: errorText(e) });
          return done(undefined);
        }
      },
    };
  }

  /** The reproduction check of a stop (outside the queue): the confirmed test must pass now and be unchanged. */
  async #reproAtStop(agent: AgentRow, sub: SubtaskRow, plan: VerifyPlan, lastMessage: unknown): Promise<{ check: StopCheck; artifacts: Record<string, string> } | undefined> {
    const rec = sub.repro;
    if (!rec?.required || !agent.snapshot || reproMode(this.#config) === 'off') return undefined;
    try {
      const root = agent.snapshot.root;
      const templates = await this.#reproTemplates(agent, sub.id);
      const { value: check, artifacts } = await this.#withArtifacts(agent, () => checkAtStop(rec, lastMessage, {
        root, templates, ...(plan.env ? { env: plan.env } : {}), ...(plan.shell ? { shell: plan.shell } : {}), signal: this.#abort.signal, secrets: this.#secrets,
      }));
      // what the run wrote is not the subagent's, and its time comes out of the stop's total
      if (plan.scope?.snapshot && Object.keys(artifacts).length) plan.scope.snapshot = { ...plan.scope.snapshot, artifacts: { ...plan.scope.snapshot.artifacts, ...artifacts } };
      plan.totalTimeoutMs = Math.max(30_000, (plan.totalTimeoutMs ?? TOTAL_TIMEOUT_MS) - check.spentMs);
      return { check, artifacts };
    } catch (e) {
      this.#log.error('reproduction check failed', { agentId: agent.agentId, error: errorText(e) });
      return undefined;
    }
  }

  #saveReproAtStop(agentId: string, sub: SubtaskRow, rep: { check: StopCheck; artifacts: Record<string, string> }): void {
    try {
      const cur = this.ledger.getSubtask(sub.requestId, sub.id);
      if (!cur || cur.agentId !== agentId) return;
      this.ledger.updateSubtask(sub.requestId, sub.id, { repro: rep.check.record }, this.#at());
      this.#addArtifacts(agentId, rep.artifacts);
      this.#log.info('reproduction at stop', { agentId, subtaskId: sub.id, state: rep.check.record.state, reason: rep.check.record.reason });
    } catch (e) {
      this.#log.error('repro record failed', { agentId, error: errorText(e) });
    }
  }

  // ------------------------------------------------------------------ session_start / stop

  #sessionStart(ev: RouterEvent, ctx: Ctx): RouterDecision {
    if (!ev.spooled) this.#warmCheckability(ev.cwd);   // decision 232 (item 4): a head start so the first request's brief can list the cells
    if (!ev.spooled) this.#reapOrphans(ev.sessionId);   // session-end cleanup: close workers orphaned by a session that ended without a SubagentStop
    const decision = this.#sessionStartContext(ev, ctx);
    // Decision 163: a newer release, at most once a day per version, for a live start only (not a replayed one).
    // It goes to the user as userMessage (systemMessage); it never joins the context the model reads.
    const notice = ev.spooled ? undefined : this.#updates?.sessionNotice();
    return notice ? { ...decision, userMessage: decision.userMessage ? `${decision.userMessage}\n${notice}` : notice } : decision;
  }

  #sessionStartContext(ev: RouterEvent, ctx: Ctx): RouterDecision {
    this.#recordClient(ev);
    const latest = this.ledger.latestRequest(ev.sessionId);
    ctx.requestId = latest?.id ?? null;
    if (ev.source === 'resume' && !ev.spooled) this.#acceptOnTurnEnd(ev.sessionId, false);   // decision 137
    if (!latest || (ev.source !== 'compact' && ev.source !== 'resume')) return NONE;
    if (latest.status === 'closed') return NONE;   // audit #13: nothing in progress to restore
    return { context: this.#summary(latest.id, ev.source === 'compact' ? 'after compaction' : 'resumed session') };
  }

  async #stop(ev: RouterEvent, ctx: Ctx): Promise<RouterDecision> {
    if (ev.agentId) return NONE;
    const latest = this.ledger.latestRequest(ev.sessionId);
    ctx.requestId = latest?.id ?? null;
    this.#expireStale(ev.sessionId);
    // Decision 175: the turn does not end here, so nothing below (acceptance, turn-end state, close) runs yet.
    // Decision 205: the turn does not end here either. A subtask result the lead has not read goes to it first, and
    // the conversation continues so it can act on it (lead-notes.ts). The next Stop finds nothing waiting.
    const unread = this.#takeLeadNotes(ev);
    if (unread.length) return { context: unread.map(n => this.#leadNoteText(n)).join('\n') };
    const hold = latest && latest.status !== 'closed' ? this.#leadStopBlock(latest, ev) : undefined;
    if (hold) return { block: { reason: hold } };
    if (!ev.spooled) this.#acceptOnTurnEnd(ev.sessionId, true);   // decision 137
    if (!latest || latest.status === 'closed') return NONE;
    if (!ev.spooled) await this.#takeTurnEnd(latest.id, ev);   // decision 137: before the hook answers
    // Audit #13: a turn the lead spent on a task notification does not answer an open question to the user.
    if (latest.status === 'awaiting_user' && this.#turnStartedByNotification(ev.sessionId)) return NONE;
    const next = awaitsUser(ev.lastAssistantMessage) ? 'awaiting_user' : 'closed';   // decision 56
    this.ledger.setRequestStatus(latest.id, next, this.#at());
    if (next === 'closed') {
      // Decision 87: a lead-direct request (L0) that ends without subtasks finished as planned.
      const delegated = this.ledger.listSubtasks(latest.id).length > 0;
      this.ledger.setOutcome(latest.id, delegated ? (latest.leadEdits ? 'lead_takeover' : 'delegated') : latest.team.leadDirect ? 'direct' : 'no_delegation');   // decision 145
      this.#recordClose(latest.id, ev);
    }
    return NONE;
  }

  /**
   * Decision 175: the lead is ending its turn although a coder subtask failed and can be tried again. The Stop
   * is blocked, once per request, when all of these hold: nothing of the request is still pending or running
   * (a later notification gives the lead another turn), the failed subtask is the latest one on its slot (no
   * newer attempt was dispatched), the slot was raised or can still be raised, the budget is not used up, and
   * the lead is not asking the user (the awaiting-user marker). Returns the reason shown to the lead.
   */
  #leadStopBlock(req: RequestRow, ev: RouterEvent): string | undefined {
    if (ev.spooled || ev.stopHookActive === true || req.stopBlocks > 0 || req.team.leadDirect) return undefined;
    // a request already waiting for the user's answer keeps waiting (the question is still open)
    if (req.status === 'awaiting_user' || awaitsUser(ev.lastAssistantMessage) || req.usedUsd >= req.budgetUsd) return undefined;
    const subs = this.ledger.listSubtasks(req.id);
    if (subs.some(s => s.status === 'pending' || s.status === 'running')) return undefined;
    const slots = this.ledger.getSlots(req.id);
    const fableOptIn = this.#config.fableOptIn === true;
    for (const sub of subs) {
      if (sub.role !== 'coder' || sub.status !== 'failed') continue;
      if (this.ledger.latestSubtaskOnSlot(req.id, sub.role, sub.slot) !== sub.id) continue;
      const slot = slots.find(x => x.role === sub.role && x.slot === sub.slot);
      const step = slot?.step ?? sub.step;
      const raised = stepIndex(step) > stepIndex(sub.step);
      if (!raised && !((slot?.upCount ?? 0) < MAX_STEP_UPS && stepUp(step, fableOptIn))) continue;
      const st = ladderStep(step);
      this.ledger.addStopBlock(req.id);
      this.#log.info('lead stop blocked: a failed subtask can be tried again', { requestId: req.id, subtaskId: sub.id, step });
      return `[do-it-all-claude-code] subtask ${sub.id} (${sub.role}) failed and no new attempt was dispatched. `
        + `Its slot ${raised ? 'now runs' : 'runs'} at ${step}: call the Agent tool for it again now with model="${st.alias}", effort="${st.effort}", `
        + 'and include what failed in the prompt. Do not tell the user the work is done or stop here. '
        + `If you need the user's decision instead, ask and end your message with ${AWAITING_USER_MARKER}.`;
    }
    return undefined;
  }

  /**
   * Decision 175: the last sentence of a failed subtask's result. While its slot was raised and the budget allows
   * another attempt, the lead is told to dispatch it again; reporting to the user is offered only otherwise.
   */
  #afterFailure(sub: SubtaskRow, what: string): string {
    const raised = this.#raisedNote(sub);
    const req = this.ledger.getRequest(sub.requestId);
    const slot = this.ledger.getSlots(sub.requestId).find(x => x.role === sub.role && x.slot === sub.slot);
    if (req && req.usedUsd < req.budgetUsd && slot && stepIndex(slot.step) > stepIndex(sub.step)) {
      return `${raised} Dispatch subtask ${sub.id} again now with these values and the SAME scope (not a narrower one), and include ${what} in its prompt; the previous attempt's changes stay in the tree as a starting point to build on, not to review. Do not report to the user before that attempt has finished.`;
    }
    return `${raised} Decide: dispatch a new attempt with ${what} (keep the same scope; the previous changes are a starting point, not to review), or report to the user.`;
  }

  readonly #roleTools = new Map<string, { stamp: string; writes: boolean }>();

  /**
   * A role file's text. With the generated plugin (config.pluginTemplateDir, decision 168), what generation makes of
   * (template, override): a generated file that is anything else is not used, and the folder is regenerated (review
   * L3). An install from before reads the plugin folder's file as it is.
   */
  #roleText(role: Role): string {
    const c = this.#config;
    if (c.pluginTemplateDir) {
      const r = effectiveRoleText(this.#home.root, c.pluginTemplateDir, role);
      if (r.regenerated) this.#log.warn('a generated role file was not what its template and override give: the plugin folder was regenerated', { role });
      return r.text;
    }
    if (!c.pluginDir) throw new Error('no plugin folder configured');
    return fs.readFileSync(path.join(c.pluginDir, 'agents', `${role}.md`), 'utf8');
  }

  /** What #roleText depends on, for the cache: the generated file, its template and its override. */
  #roleStamp(role: Role): string {
    const mt = (p: string | undefined): string => { if (!p) return ''; try { return String(fs.statSync(p).mtimeMs); } catch { return '-'; } };
    const c = this.#config;
    return [
      mt(c.pluginDir && path.join(c.pluginDir, 'agents', `${role}.md`)),
      mt(c.pluginTemplateDir && path.join(c.pluginTemplateDir, 'agents', `${role}.md`)),
      mt(c.pluginTemplateDir && path.join(this.#home.root, 'roles', `${role}.json`)),
    ].join(':');
  }

  /**
   * Decision 103 (audit #6): whether a role can write files, from its role file's `tools`
   * (<pluginDir>/agents/<role>.md, core readRoleFile). No tools line = all tools (Claude Code), so it writes.
   * A role file that cannot be read counts as read-only: an unknown sibling never excuses a change.
   */
  /**
   * Decision 219: whether a role is known to write nothing: its role file has no edit tool. Not #roleWrites' false,
   * which also covers a role file that cannot be read; without the plugin folder, the default reviewer alone.
   */
  #roleReadOnly(role: string): boolean {
    if (!this.#config.pluginDir) return role === 'reviewer';
    if (!isRoleName(role)) return false;
    try {
      const text = this.#roleText(role);
      if (roleFloorProblems(text, role).length) return false;
      const tools = parseRoleFile(text).tools.map(x => x.replace(/\(.*$/, '').trim());
      return tools.length > 0 && !tools.some(x => EDIT_TOOLS.has(x));
    } catch { return false; }
  }

  #roleWrites(role: string): boolean {
    if (!this.#config.pluginDir || !isRoleName(role)) return false;
    try {
      const hit = this.#roleTools.get(role);
      if (hit && hit.stamp === this.#roleStamp(role)) return hit.writes;
      // decision 168: the runtime floor over the (generated) role file; one that breaks it excuses nothing
      const text = this.#roleText(role);
      const floor = roleFloorProblems(text, role);
      if (floor.length) throw new Error(`breaks the role floor: ${floor.map(p => `${p.path}: ${p.message}`).join('; ')}`);
      const tools = parseRoleFile(text).tools.map(x => x.replace(/\(.*$/, '').trim());
      const writes = tools.length === 0 || tools.some(x => EDIT_TOOLS.has(x));
      this.#roleTools.set(role, { stamp: this.#roleStamp(role), writes });
      return writes;
    } catch (e) {
      this.#log.warn('role file unreadable: its subagents do not excuse changes of siblings', { role, error: errorText(e) });
      return false;
    }
  }

  /** Decision 97: the relay's routerClient from SessionStart (what the hooks of this session see). */
  #recordClient(ev: RouterEvent): void {
    const c = ev.raw.routerClient;
    if (!c || typeof c !== 'object' || Array.isArray(c)) return;
    const o = c as Record<string, unknown>;
    const text = (v: unknown) => (typeof v === 'string' && v.length <= 1024 ? v : null);
    const port = typeof o.port === 'number' && Number.isInteger(o.port) && o.port > 0 && o.port < 65536 ? o.port : null;
    try {
      this.ledger.setClient({
        sessionId: ev.sessionId, node: text(o.node), nodeVersion: text(o.nodeVersion), routerHome: text(o.routerHome), port,
        seenAt: ev.spooled && ev.receivedAt ? ev.receivedAt : this.#at(),   // a replayed start keeps its own time
      });
    } catch (e) {
      this.#log.warn('router client not recorded', { sessionId: ev.sessionId, error: errorText(e) });
    }
  }

  /** Whether the session's latest prompt was a task notification (read from the recorded events). */
  #turnStartedByNotification(sessionId: string): boolean {
    const payload = this.ledger.lastEventPayload(sessionId, 'prompt_submit');
    return !!payload && storedPromptKind(payload) === 'notification';   // decision 141: the stored kind, not the text
  }

  /** Audit #11: a subtask the router allowed but whose subagent never started is cancelled after a while. */
  #expireStale(sessionId: string): void {
    const before = new Date(this.#now().getTime() - STALE_PENDING_MS).toISOString();
    const gone = this.ledger.cancelStalePending(sessionId, before, this.#at());
    if (gone.length) this.#log.warn('subtasks allowed but never started were cancelled', { sessionId, subtasks: gone });
  }

  /**
   * Session-end cleanup. A Claude Code session can end — quit, /clear, logout, a killed or crashed `-p` run — while
   * a worker it dispatched is still running. Claude Code then sends no SubagentStop, so the subtask stays 'running',
   * its request stays open, and the worker's cost is never counted. There is no reliable SessionEnd signal for every
   * such path (headless and crash cases especially: see the plugin's hooks), and the daemon must not touch a running
   * subtask at its own shutdown (a restart replays the real stop — shutdown.test.ts). So each live SessionStart
   * reconciles OTHER sessions (`exceptSessionId` is the one starting now, which for a resume/compact is legitimately
   * continuing): a subtask left running far longer than any worker + verify could take (ORPHAN_RUNNING_MS) belongs to
   * a session that has gone. It is closed as cut off (status 'cancelled', verdict 'unverified'); once its request has
   * nothing else pending or running, the request is closed, which reads the worker's cost from its transcript as for
   * any close (#recordClose -> #rereadAgents; replaceAgentCosts is idempotent, so there is no double count).
   */
  #reapOrphans(exceptSessionId: string | undefined): void {
    const before = new Date(this.#now().getTime() - ORPHAN_RUNNING_MS).toISOString();
    let orphans: ReturnType<Ledger['orphanRunningSubtasks']> = [];
    try { orphans = this.ledger.orphanRunningSubtasks(before, exceptSessionId); }
    catch (e) { this.#log.error('orphan sweep failed', { error: errorText(e) }); return; }
    if (!orphans.length) return;
    const at = this.#at();
    const byRequest = new Map<string, typeof orphans>();
    for (const o of orphans) { const g = byRequest.get(o.requestId) ?? []; g.push(o); byRequest.set(o.requestId, g); }
    for (const [requestId, group] of byRequest) {
      // Cancel the orphan subtask (cut off, unverified). The agent's stoppedAt is left null on purpose: the worker
      // truly never stopped, so #rereadAgents counts its transcript as a partial cost; the subtask is now 'cancelled'
      // and so is excluded from any later sweep regardless.
      for (const o of group) this.ledger.updateSubtask(requestId, o.subtaskId, { status: 'cancelled', verdict: 'unverified' }, at);
      const req = this.ledger.getRequest(requestId);
      if (!req || req.status === 'closed') continue;
      // Leave the request open while a not-yet-stale worker of it is still running (it crosses the threshold later).
      if (this.ledger.listSubtasks(requestId).some(x => x.status === 'pending' || x.status === 'running')) continue;
      this.ledger.setRequestStatus(requestId, 'closed', at);
      this.ledger.setOutcome(requestId, req.leadEdits ? 'lead_takeover' : 'delegated');
      const main = mainTranscriptFromSubagent(group.map(o => o.transcriptPath).find((p): p is string => !!p));
      const cwd = group.map(o => o.cwd).find((c): c is string => !!c);
      const ev = { type: 'stop', sessionId: req.sessionId, raw: main ? { transcript_path: main } : {}, receivedAt: at, ...(cwd ? { cwd } : {}) } as unknown as RouterEvent;
      this.#recordClose(requestId, ev);   // reads the worker cost (and lead usage, best effort) from the transcript, writes the request record
      this.#log.warn('orphaned subtasks from an ended session closed as cut off (unverified)', { requestId, sessionId: req.sessionId, subtasks: group.map(o => o.subtaskId) });
    }
  }

  /** Audit #11: a notification that the subagent was killed or failed ends its subtask (verify never ran). */
  #notificationStatus(agentId: string, ev: RouterEvent, prompt: string): void {
    const status = (ev.notification?.status ?? /<status>\s*([^<\s]+)\s*<\/status>/.exec(prompt)?.[1] ?? '').toLowerCase();
    const ended = status === 'killed' || status === 'stopped' || status === 'cancelled' ? 'cancelled'
      : status === 'failed' || status === 'error' ? 'failed' : undefined;
    if (!ended) return;
    const agent = this.ledger.getAgent(agentId);
    if (!agent?.requestId || !agent.subtaskId) return;
    const sub = this.ledger.getSubtask(agent.requestId, agent.subtaskId);
    if (!sub || (sub.status !== 'pending' && sub.status !== 'running')) return;
    this.ledger.updateSubtask(agent.requestId, sub.id, { status: ended }, this.#at());
    this.ledger.updateAgent(agentId, { stoppedAt: this.#at() });
  }

  // ------------------------------------------------------------------ pre_compact

  /**
   * Spec 3.6: just before compaction, leave the ledger state; the hook's plain stdout is also the
   * compaction guidance. Only while a request is in progress (open or awaiting the user); session_start
   * (compact) re-injects the full summary afterwards.
   */
  #preCompact(ev: RouterEvent, ctx: Ctx): RouterDecision {
    const r = this.ledger.latestRequest(ev.sessionId);
    ctx.requestId = r?.id ?? null;
    if (!r || r.status === 'closed') return NONE;
    const subs = this.ledger.listSubtasks(r.id);
    const shown = subs.slice(-MAX_COMPACT_SUBTASKS);
    const open = subs.filter(s => s.status === 'pending' || s.status === 'running');
    const line = (s: SubtaskRow) => {
      const st = ladderStep(s.step);
      const scope = s.unscoped ? 'whole repo' : s.writeScope.join(', ') || 'none (writes nothing)';
      return `  - ${s.id}: ${s.role}#${s.slot} @${s.step} (model=${st.alias}, effort=${st.effort}) ${s.status}${s.verdict ? `/${s.verdict}` : ''}; scope: ${scope}`;
    };
    return {
      context: [
        'Do It All Claude Code: keep this team state in the compacted summary.',
        `- Request ${r.id}: level ${r.level} (source=${r.triage.source}), preset ${r.preset}, budget $${r.budgetUsd}, spent $${r.usedUsd.toFixed(4)}.`,
        ...(subs.length ? ['- Subtasks (ID: role#slot @step (model, effort) status; scope):', ...shown.map(line)] : ['- No subtasks dispatched yet.']),
        ...(subs.length > shown.length ? [`  (${subs.length - shown.length} earlier subtasks omitted)`] : []),
        open.length ? `- Unfinished: ${open.map(s => s.id).join(', ')}. Keep their IDs, roles, steps and scopes so they can be continued.` : '- All dispatched subtasks are finished.',
        '- Keep the Agent prompt format exactly: first line [subtask:<ID>], second line [scope: <glob>, <glob>], with the model and effort of the subtask\'s step.',
      ].join('\n'),
    };
  }

  // ------------------------------------------------------------------ router tools (decisions 127-129, 134)

  /**
   * PreToolUse of a router MCP tool: lead only. A call from the main session leaves a ticket under its
   * tool-use id (the tools/call that follows carries the same id) and is allowed without a prompt; a call
   * from inside a subagent is denied and gets no ticket.
   */
  #preRouterTool(ev: RouterEvent, ctx: Ctx): RouterDecision {
    ctx.requestId = this.ledger.latestRequest(ev.sessionId)?.id ?? null;
    if (ev.agentId) return { deny: { reason: routerToolErrorText('not_lead') } };
    if (ev.spooled) return NONE;
    const toolUseId = str(ev.raw.tool_use_id);
    const tool = routerToolName(ev.toolName);
    if (toolUseId && tool) this.#tickets.add(toolUseId, ev.sessionId, tool, this.#now().getTime());
    return { allow: { reason: '[do-it-all-claude-code] router tool call by the lead' } };
  }

  /**
   * One call of a router MCP tool, as the plugin's server posts it. The session comes from the ticket its
   * PreToolUse left (decision 134); without a tool-use id only router_get_plan is answered, for the session
   * the server was started in, and says so. Runs in the session's queue like a hook event. Never throws.
   */
  async tool(body: unknown): Promise<RouterToolResult> {
    const parsed = RouterToolCall.safeParse(body);
    if (!parsed.success) return toolError('invalid_input', 'the call is malformed.');
    const call = parsed.data;
    const def = routerToolDef(call.tool);
    if (!def) return toolError('unknown_tool');
    const toolUseId = toolUseIdOf(call.meta);
    let sessionId = toolUseId ? this.#tickets.redeem(toolUseId, def.name, this.#now().getTime()) : undefined;
    let boundBy: 'ticket' | 'spawn_session' = 'ticket';
    if (!sessionId && !toolUseId && def.name === 'router_get_plan' && call.bind.spawnSessionId) {
      sessionId = call.bind.spawnSessionId;
      boundBy = 'spawn_session';
    }
    if (!sessionId) return toolError('not_bound');
    const input = def.input.safeParse(call.input ?? {});
    if (!input.success) {
      return toolError('invalid_input', input.error.issues.slice(0, 5).map(i => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ').slice(0, 400));
    }
    const sid = sessionId;
    return this.#queue.run(sid, () => {
      const ctx: Ctx = { requestId: null };
      let out: RouterToolResult;
      try {
        out = this.#runTool(def.name, input.data, { sessionId: sid, cwd: call.bind.projectDir, boundBy }, ctx);
      } catch (e) {
        this.#log.error('router tool failed', { tool: def.name, sessionId: sid, error: errorText(e) });
        out = toolError('internal');
      }
      try {
        this.ledger.insertEvent({
          sessionId: sid, requestId: ctx.requestId, agentId: null, type: 'tool_call', toolName: def.name, receivedAt: this.#at(), spooled: false,
          payload: eventPayload({ tool: def.name, input: input.data, ok: out.ok, ...(out.ok ? {} : { code: out.code }), boundBy }, this.#secrets),
        });
      } catch (e) {
        this.#log.error('tool call record failed', { tool: def.name, error: errorText(e) });
      }
      return out;
    });
  }

  #runTool(name: RouterToolName, input: unknown, bind: ToolBinding, ctx: Ctx): RouterToolResult {
    if (name === 'router_get_plan') return this.#toolPlan(bind, ctx);
    if (name === 'router_project_isolation') return this.#toolProjectIsolation(input as ProjectIsolationInput, bind, ctx);   // decision 192 (Q3): needs no open request
    const req = this.ledger.latestRequest(bind.sessionId);
    if (!req || req.status === 'closed') return toolError('no_request');
    ctx.requestId = req.id;
    switch (name) {
      case 'router_report_triage': return this.#toolReportTriage(req, input as ReportTriageInput, bind);
      case 'router_report_result': return this.#toolReportResult(req, input as ReportResultInput);
      case 'router_request_escalation': return this.#toolEscalation(req, input as RequestEscalationInput);
      case 'router_request_scope': return this.#toolScope(req, input as RequestScopeInput);
      default: return toolError('unknown_tool');
    }
  }

  /**
   * decision 192 (Q3): turn git-worktree isolation on or off for this session's project. Turning it on (or any
   * change to the project's own files) needs the user's agreement — the lead asks first, then calls again with
   * userConfirmed true (as escalation/scope). Turning it off when only the router-home state changes applies at
   * once. The home state is written last (setProjectWorktree), so a failed project write never leaves the state
   * saying "on" with no settings. The result names the files changed and how to undo it.
   */
  #toolProjectIsolation(input: ProjectIsolationInput, bind: ToolBinding, ctx: Ctx): RouterToolResult {
    const open = this.ledger.latestRequest(bind.sessionId);
    if (open && open.status !== 'closed') ctx.requestId = open.id;   // bind the tool_call event to the request
    const cwd = this.sessionCwd(bind.sessionId) ?? bind.cwd;
    const root = cwd ? workTreeRoot(cwd) : undefined;
    if (!root) return toolError('not_allowed', 'this session is not inside a git repository, so there is no work tree to isolate — make the change yourself.');
    const home = this.#home.root;
    const preview = setProjectWorktree(root, input.enable, home, { dryRun: true });   // the project files this would change
    if (preview.changed.length && input.userConfirmed !== true) {
      return toolError('needs_user', `ask the user whether to turn git-worktree isolation ${input.enable ? 'on' : 'off'} for this project (it ${input.enable ? 'writes' : 'removes'} worktree.baseRef in .claude/settings.local.json and a ".claude/worktrees/" line in .gitignore), then, only if they agree, call again with userConfirmed true.`);
    }
    let res: ReturnType<typeof setProjectWorktree>;
    try { res = setProjectWorktree(root, input.enable, home); }
    catch (e) { return toolError('internal', `could not write the project's worktree settings (${errorText(e)}); changed before the failure: ${preview.changed.join(', ') || 'none'}.`); }
    const undo = input.enable ? 'router_project_isolation { enable: false } (or `do-it-all-claude-code project disable`)' : 'router_project_isolation { enable: true, userConfirmed: true } (or `do-it-all-claude-code project enable`)';
    const note = (input.enable
      ? `Worktree isolation is on${res.changed.length ? ` (changed ${res.changed.join(', ')})` : ' (already on; nothing to change)'}. It applies to subtasks dispatched from now on; subtasks already running keep their worktree.`
      : `Worktree isolation is off${res.changed.length ? ` (changed ${res.changed.join(', ')})` : ' (no project files changed)'}. The team still works here; edits to the shared checkout take turns.`)
      + ` Undo with ${undo}.`;
    return { ok: true, result: { worktree: res.worktree, changed: res.changed, note } };
  }

  /** What a slot's next Agent call must use. */
  #slotView(requestId: string, role: Role, slot: number, fallback: LadderId) {
    const state = this.ledger.getSlots(requestId).find(x => x.role === role && x.slot === slot);
    const step = state?.step ?? fallback;
    const st = ladderStep(step);
    const upCount = state?.upCount ?? 0;
    return { role, slot, step, model: st.alias, effort: st.effort, upCount, upsLeft: Math.max(0, MAX_STEP_UPS - upCount) };
  }

  /** router_get_plan: the ledger's view of the session's latest request. Read-only; opens nothing. */
  #toolPlan(bind: ToolBinding, ctx: Ctx): RouterToolResult {
    const view = this.status(bind.sessionId);
    if (!view.request) return { ok: true, result: { request: null, boundBy: bind.boundBy } };
    const r = view.request;
    ctx.requestId = r.id;
    const row = this.ledger.getRequest(r.id);
    const slots = this.ledger.getSlots(r.id);
    return {
      ok: true,
      result: {
        requestId: r.id,
        request: {
          id: r.id, level: r.level, preset: r.preset, leadDirect: r.leadDirect, status: r.status, budgetUsd: r.budgetUsd, usedUsd: r.usedUsd,
          source: r.source, l3Signs: (row?.triage as { l3Signs?: unknown } | undefined)?.l3Signs === true,
          ...(r.checkability ? { checkability: r.checkability } : {}),   // decision 231
        },
        roles: view.roles.map(x => {
          const upCount = slots.find(y => y.role === x.role && y.slot === x.slot)?.upCount ?? 0;
          return { ...x, upCount, upsLeft: Math.max(0, MAX_STEP_UPS - upCount) };
        }),
        subtasks: this.ledger.listSubtasks(r.id).slice(-MAX_PLAN_SUBTASKS).map(s => ({
          id: s.id, role: s.role, slot: s.slot, step: s.step, status: s.status, verdict: s.verdict, attempts: s.attempts,
          scope: s.unscoped ? null : s.writeScope, unscoped: s.unscoped, protectedGranted: s.protectedGranted,
          ...(s.difficulty ? { difficulty: s.difficulty, difficultySource: s.difficultySource } : {}),   // decision 230
          review: s.review ? { verdict: s.review.verdict, by: s.review.by } : null,
          ...(s.repro ? { repro: { required: s.repro.required, ...(s.repro.state ? { state: s.repro.state } : {}), ...(s.repro.reason ? { reason: s.repro.reason } : {}) } } : {}),
        })),
        pendingUser: this.ledger.listConfirmations(r.id).map(c => ({ kind: c.kind, subtaskId: c.subtaskId })),
        boundBy: bind.boundBy,
      },
    };
  }

  /**
   * router_report_triage: the lead's size judgement, kept on the request as a label for calibrating the
   * triage (decisions 109, 111), before the first subtask only. A judgement larger than the plan re-plans the
   * request exactly where the lead's first Agent call would (decisions 113, 119), through the same function,
   * so the Agent call that follows finds a team request and does not re-plan again.
   */
  #toolReportTriage(req: RequestRow, raw: ReportTriageInput, bind: ToolBinding): RouterToolResult {
    if (this.ledger.listSubtasks(req.id).length) return toolError('too_late');
    const v = normalizeLeadTriage(raw);
    this.ledger.setLeadTriage(req.id, { ...v, at: this.#at(), plannedLevel: req.level, plannedLeadDirect: req.team.leadDirect === true });
    // Decision 230 (item 2): the request's difficulty is the HIGHER of the lead's report and the router's rule floor
    // (set at triage, difficultySource 'router'). The report never lowers the floor; the floor never lowers the report.
    const reported = v.difficulty;
    const floorDiff = req.triage.difficultySource === 'router' ? req.triage.difficulty : undefined;
    const cands = [reported, floorDiff].filter((d): d is Difficulty => d !== undefined);
    const difficulty: Difficulty = cands.length ? cands.reduce((a, b) => maxDifficulty(a, b)) : DEFAULT_DIFFICULTY;
    const source: DifficultySource = cands.length === 0 ? 'default'
      : floorDiff !== undefined && (reported === undefined || difficultyRank(floorDiff) > difficultyRank(reported)) ? 'router' : 'lead';
    req = this.ledger.setRequestDifficulty(req.id, difficulty, source, undefined, reported !== undefined);
    let now = req;
    // Decision 119/226 (narrowed by decision 230 item 1): the only re-plan a report still makes is L2 -> L3 for an
    // architecture change. The lead-direct re-plans are gone: a lead at L1+ always delegates, so a 'direct' report no
    // longer flips a team request back to lead-direct, and a 'hard direct' report no longer delegates a lead-direct one.
    if (v.kind === 'team') {
      const { presets } = this.#resolver.resolve(bind.cwd, req.leadModel ?? undefined);
      const wantL3 = v.level === 'L3' && !presets.L3.leadDirect;
      const why = `the lead judged the request as ${v.level} (about ${v.files} file${v.files === 1 ? '' : 's'}, confidence ${v.confidence.toFixed(2)})`;
      if (req.team.leadDirect) {
        const level: Level = wantL3 ? 'L3' : 'L2';
        if (!presets[level].leadDirect) now = this.#replanAs(req, level, presets, `${why} in a lead-direct ${req.level} request`);
      } else if (wantL3 && this.#offersL3(req)) {
        now = this.#replanAs(req, 'L3', presets, why);
      }
    } else if (req.team.leadDirect && difficulty === 'hard' && !req.forcedFrom && req.triage.source !== 'manual') {
      // Decision 230: on a lead-direct level (L0, or a teams.yaml lead_direct) a HARD change — by the lead's report or
      // the router floor — does not stay with the lead: it goes to a one-coder team at the hard cell (s5, a worker above
      // the lead's model). routine/moderate direct reports stay with the lead. (The brief's "hard invite" promises this.)
      const { presets } = this.#resolver.resolve(bind.cwd, req.leadModel ?? undefined);
      const team: TeamPreset = { ...presets.L1, leadDirect: false };
      const t = withKind({
        ...req.triage, level: 'L1', preset: team.id, budgetUsd: team.budgetUsd,
        rationale: `re-planned as a delegated L1: a ${v.files === 1 ? 'one-file' : `${v.files}-file`} change judged hard goes to a worker on a stronger model (${req.triage.rationale})`,
      }, team);
      this.#log.info('hard change delegated from a lead-direct level', { requestId: req.id, from: req.level });
      now = this.ledger.escalateRequest(req.id, t, team);
    }
    // decision 225: a hard task that is delegated gets room for an Opus worker (L2 budget floor x1.5), never above a user-set budget.
    if (difficulty === 'hard' && now.team.leadDirect !== true && this.#config.budgetsUsd?.[now.level] === undefined) {
      const bumped = Math.round(Math.max(now.budgetUsd, PROVISIONAL_BUDGET_USD.L2) * 1.5 * 100) / 100;
      if (bumped > now.budgetUsd) now = this.ledger.setRequestDifficulty(now.id, difficulty, source, bumped, reported !== undefined);
    }
    const replanned = now.level !== req.level || now.team.leadDirect !== req.team.leadDirect;
    return {
      ok: true,
      result: {
        requestId: req.id, recorded: true, replanned, level: now.level, preset: now.preset, leadDirect: now.team.leadDirect === true,
        budgetUsd: now.budgetUsd, difficulty, difficultySource: source,
        // Decision 231: the brief no longer prints per-role cells (the lead cannot derive them: checkability drives the
        // coder's), so the answer carries them — always, re-planned or not. A call with other values is refused with these.
        ...(now.team.leadDirect ? {} : { calls: this.#callValues(now) }),
        ...(replanned ? { brief: this.#triageContext(now.triage, now.team, bind.cwd, now.leadModel, { checkability: now.checkability ?? undefined }) } : {}),
      },
    };
  }

  /**
   * Decision 231: for each role of the team, the model/effort to call it with at each difficulty, given this
   * request's checkability — what the brief used to print statically. A source-changing coder follows checkability;
   * the other roles follow the 226 table. A user teams.yaml start overrides, as everywhere.
   */
  #callValues(req: RequestRow): string {
    const opts = { checkable: isCheckable(req.checkability), notch: profileNotch(profileOf(this.#config)), fableOptIn: this.#config.fableOptIn === true };
    // decision 232: the shared roleCallValues (core) is what the brief lists too, so the answer and the brief cannot drift.
    const lines = req.team.roles.filter(r => r.count > 0).map(r =>
      `   - ${r.role}: subagent_type "do-it-all-claude-code:${r.role}"; ${roleCallValues(r, opts)}`);
    const note = req.checkability === 'checkable' ? 'the router can check results here (tests run)'
      : req.checkability === 'probing' || req.checkability === null ? 'checking whether tests run here'
        : 'the router cannot check results here (tests do not run), so a source-changing coder starts on a stronger model';
    return `Model and effort for each subtask's difficulty (${note}); a call with other values is refused with the right ones:\n${lines.join('\n')}`;
  }

  #reviewSignal(req: RequestRow, sub: SubtaskRow, review: SubtaskReview, extra: { issues?: number | undefined; categories?: readonly string[] | undefined }, at: string): void {
    const agent = sub.agentId ? this.ledger.getAgent(sub.agentId) : undefined;
    const detail = [
      `${review.verdict} by ${review.by}${review.bySubtaskId ? ` (subtask ${review.bySubtaskId})` : ''}`,
      ...(extra.issues !== undefined ? [`issues ${extra.issues}`] : []),
      ...(extra.categories?.length ? [`categories ${extra.categories.join(', ')}`] : []),
      ...(review.margin ? [`margin ${review.margin}`] : []),
    ].join('; ');
    this.ledger.insertSignals({ requestId: req.id, subtaskId: sub.id, agentId: sub.agentId ?? null, attempt: agent?.stopCount ?? sub.attempts, at },
      [{ kind: 'review', ok: review.verdict === 'accept', detail }]);
  }

  /**
   * A reject of a finished subtask: failed, whatever verify said, and one failure of its slot. Two in a row
   * raise the slot like a verify miss does (same function, same 3-raise limit). An accept ends the streak; a
   * verify pass alone does not, since the reject that matters here comes after a pass.
   */
  #applyReject(req: RequestRow, sub: SubtaskRow, review: SubtaskReview, extra: { issues?: number | undefined; categories?: readonly string[] | undefined }, at: string): { raisedTo?: LadderId; atLimit: boolean } {
    this.ledger.updateSubtask(req.id, sub.id, { status: 'failed', verdict: 'rejected', review }, at);
    this.#reviewSignal(req, sub, review, extra, at);
    this.#otherResult(req.id, sub, at);   // step-down (decision 135): a reject ends an easy streak
    const slot = this.ledger.getSlots(req.id).find(x => x.role === sub.role && x.slot === sub.slot);
    if (slot && slot.step !== sub.step) return { atLimit: false };   // the slot was raised since this attempt ran
    const streak = (slot?.failStreak ?? 0) + 1;
    if (streak < REJECTS_FOR_RAISE) {
      this.ledger.setSlotCounters(req.id, sub.role, sub.slot, sub.step, { failStreak: streak }, at);
      return { atLimit: false };
    }
    this.#stepUpAfterMiss(req.id, sub, at, 'rejected');
    const after = this.ledger.getSlots(req.id).find(x => x.role === sub.role && x.slot === sub.slot);
    if (after && after.step !== sub.step) return { raisedTo: after.step, atLimit: false };
    this.ledger.setSlotCounters(req.id, sub.role, sub.slot, sub.step, { failStreak: 0 }, at);
    return { atLimit: true };
  }

  // ------------------------------------------------------------------ the review read from the report (decision 145)
  //
  // A reviewer or tester begins its report with "Verdict: accept|reject" and "Margin: easy|normal", and when
  // it reviewed more than one writer, a "Subtask: <id>[, <id>...]" line naming which writer(s) the verdict is
  // about (Appendix B). The lead was asked to pass these on with router_report_result and did not (integration
  // round 5), and copying tokens through the lead costs lead tokens for nothing. So the daemon applies them
  // itself when the judge's own subtask has finished, exactly as that tool call would: to the writer subtasks
  // of the same request that had passed before the judge was dispatched. With a Subtask line it applies the
  // verdict to the named writers; with one writer and no line, to that writer. When several writers were judged
  // and the line is missing or names an id the judge did not judge, it falls back to the old behaviour (an
  // accept counts for all of them, a reject for none) and records the fall-back as a signal on the judge.

  /** The writer subtasks a judge's verdict is about: passed, and finished before the judge started. */
  #judgedWriters(requestId: string, judge: SubtaskRow): SubtaskRow[] {
    return this.ledger.listSubtasks(requestId).filter(s => s.id !== judge.id && REVIEWED_ROLES.includes(s.role)
      && s.status === 'passed' && s.updatedAt <= judge.createdAt);
  }

  #applyReportVerdict(agentId: string, reported: ReportVerdict | undefined): void {
    try {
      const agent = this.ledger.getAgent(agentId);
      if (!agent?.requestId || !agent.subtaskId || !reported) return;
      const req = this.ledger.getRequest(agent.requestId);
      const judge = this.ledger.getSubtask(agent.requestId, agent.subtaskId);
      if (!req || !judge || !isJudgeRole(judge.role) || judge.status !== 'passed') return;   // its verdict counts once it finished itself
      const writers = this.#judgedWriters(req.id, judge);
      if (!writers.length) return;
      // Appendix B: a "Subtask:" line names which writer(s) the verdict is about. Apply it to them; otherwise
      // keep the old behaviour (one writer -> that writer; several -> accept for all, reject for none) and
      // record the fall-back. The verdict then counts toward each target's slot: two rejects raise it, two
      // easy passes step it down.
      let targets: SubtaskRow[];
      let fallback: string | undefined;
      if (reported.subtasks?.length) {
        const named = reported.subtasks.map(id => writers.find(w => w.id === id)).filter((w): w is SubtaskRow => !!w);
        const unknown = reported.subtasks.filter(id => !writers.some(w => w.id === id));
        if (unknown.length || !named.length) {
          fallback = unknown.length ? `named a subtask it did not judge (${unknown.join(', ')})` : 'named no judged subtask';
          targets = reported.verdict === 'reject' && writers.length > 1 ? [] : writers;
        } else targets = named;
      } else if (writers.length > 1) {
        fallback = 'several writers, no "Subtask:" line';
        targets = reported.verdict === 'reject' ? [] : writers;
      } else targets = writers;
      for (const w of targets) {
        if (w.review?.bySubtaskId === judge.id && w.review.verdict === reported.verdict) continue;   // the judge stopped twice
        const res = this.#toolReportResult(req, {
          subtaskId: w.id, verdict: reported.verdict, by: judge.role as 'reviewer' | 'tester', bySubtaskId: judge.id,
          ...(reported.margin ? { margin: reported.margin } : {}),
        });
        this.#log.info('review read from the report', { requestId: req.id, subtaskId: w.id, by: judge.id, verdict: reported.verdict, margin: reported.margin ?? null, ok: res.ok });
      }
      if (fallback) {
        // record the fall-back without any report prose (decision 141): a signal on the judge's own subtask
        const applied = targets.length ? `applied to ${targets.map(w => w.id).join(', ')}` : 'not credited to any slot';
        this.ledger.insertSignals(
          { requestId: req.id, subtaskId: judge.id, agentId: judge.agentId ?? null, attempt: judge.attempts, at: this.#at() },
          [{ kind: 'review', ok: targets.length > 0, detail: `verdict ${reported.verdict} over ${writers.length} writers not attributed (${fallback}); ${applied}` }]);
        this.#log.info('review verdict not attributed to one writer', { requestId: req.id, by: judge.id, verdict: reported.verdict, writers: writers.length, named: reported.subtasks ?? null, fallback });
      }
    } catch (e) {
      this.#log.error('review from the report not applied', { agentId, error: errorText(e) });
    }
  }

  /**
   * What the lead's line about a passed subtask adds (decision 145): for a judge, what was recorded from its
   * report; for a writer, the one tool that matters at this moment, by its full name.
   */
  #passedNote(requestId: string, sub: SubtaskRow, agentId: string): string {
    const tool = (name: string) => `${ROUTER_TOOL_PREFIX}${name} (load it with ToolSearch first)`;
    if (isJudgeRole(sub.role)) {
      const judged = this.ledger.listSubtasks(requestId).filter(s => s.review?.bySubtaskId === sub.id);
      if (judged.length) {
        const r = judged[0]!.review!;
        const ids = judged.map(s => s.id).join(', ');
        if (r.verdict === 'accept') return ` Its verdict was recorded from its report: accept${r.margin ? ` (margin ${r.margin})` : ''} for subtask ${ids}.`;
        const w = this.ledger.getSubtask(requestId, judged[0]!.id)!;
        return ` Its verdict was recorded from its report: reject for subtask ${ids}.` + this.#raisedNote(w) + ' Dispatch that subtask again with what was wrong, or report to the user.';
      }
      const open = this.#judgedWriters(requestId, sub);
      if (!open.length) return '';
      return ` No verdict was recorded from its report (${open.length > 1 ? `it judged ${open.length} subtasks: ${open.map(s => s.id).join(', ')}` : 'no single "Verdict:" line'}): report it with ${tool('router_report_result')}.`;
    }
    if (!REVIEWED_ROLES.includes(sub.role)) return '';
    const asked = this.#scopeAsked.delete(agentId);
    // Decision 232 (item 6): on a pass with no reviewer/tester still to judge it, the lead need not call
    // router_report_result — it just answers the user. (A reject still goes through router_request_escalation.)
    const judgePending = this.ledger.listSubtasks(requestId).some(s => (s.role === 'reviewer' || s.role === 'tester') && (s.status === 'pending' || s.status === 'running'));
    const noReport = judgePending ? '' : ' No router_report_result is needed for a pass — answer the user.';
    return noReport + ` If the result is wrong although verify passed, do not fix it yourself: call ${tool('router_request_escalation')} for this subtask, then dispatch it again.`
      + (asked ? ` Its report asks for paths outside its scope: to grant them, call ${tool('router_request_scope')}.` : '');
  }

  /** Decision 232 (item 5): the files a subtask changed, as a short stat, so the lead need not run `git diff` to summarise. */
  #changedStat(sub: SubtaskRow): string {
    const files = sub.changes?.files ?? [];
    if (!files.length) return '';
    const top = files.slice(0, 8).map(f => `${f.path} (${f.state === 'deleted' ? 'deleted' : f.state === 'new' ? 'new' : f.binary ? 'binary' : `+${f.added}/-${f.removed}`})`);
    const more = files.length > top.length ? ` and ${files.length - top.length} more` : '';
    return ` Changed ${files.length} file${files.length === 1 ? '' : 's'}: ${top.join(', ')}${more}.`;
  }

  /** router_report_result: the judgement of a finished subtask by the lead, or by a reviewer or tester subtask. */
  #toolReportResult(req: RequestRow, i: ReportResultInput): RouterToolResult {
    const sub = this.ledger.getSubtask(req.id, i.subtaskId);
    if (!sub) return toolError('unknown_subtask');
    if (sub.status === 'pending' || sub.status === 'running') return toolError('not_finished');
    if (sub.status === 'cancelled') return toolError('not_allowed', 'the subtask was cancelled; there is no result to judge.');
    if (i.by !== 'lead') {
      const judge = this.ledger.getSubtask(req.id, i.bySubtaskId!);
      if (!judge) return toolError('unknown_subtask', `no subtask ${i.bySubtaskId} in the current request.`);
      if (judge.role !== i.by) return toolError('not_allowed', `subtask ${judge.id} is a ${judge.role}, not a ${i.by}.`);
      const finished = judge.status === 'passed' || (judge.status === 'hitl' && (judge.verdict === 'held' || judge.verdict === 'unverified'));
      if (!finished) return toolError('not_allowed', `subtask ${judge.id} must be finished without a failure of its own before its verdict counts.`);
    }
    // Decision 230 (item 4): the lead cannot close an unverified subtask with verdict accept while its one stronger
    // retry is still pending — the router answers with the retry's Agent-call values so the lead dispatches it instead.
    if (i.verdict === 'accept') {
      const retry = this.#pendingUnverifiedRetry(req.id, sub);
      if (retry) {
        return {
          ok: false, code: 'not_allowed',
          message: routerToolErrorText('not_allowed', `subtask ${sub.id} could not be verified and has one stronger attempt left: dispatch it again at ${retry.step} (model="${retry.model}", effort="${retry.effort}") before accepting it.`),
          result: { requestId: req.id, subtaskId: sub.id, recorded: false, retry: { subagentType: retry.subagentType, model: retry.model, effort: retry.effort, step: retry.step } },
        };
      }
    }
    const at = this.#at();
    const review: SubtaskReview = { verdict: i.verdict, by: i.by, ...(i.bySubtaskId ? { bySubtaskId: i.bySubtaskId } : {}), ...(i.margin ? { margin: i.margin } : {}), at };
    const extra = { issues: i.issues, categories: i.categories };
    let raisedTo: LadderId | undefined;
    let steppedDownTo: LadderId | undefined;
    let atLimit = false;
    if (i.verdict === 'accept') {
      this.ledger.updateSubtask(req.id, sub.id, { review }, at);
      this.#reviewSignal(req, sub, review, extra, at);
      if (this.ledger.getSlots(req.id).some(x => x.role === sub.role && x.slot === sub.slot)) {
        this.ledger.setSlotCounters(req.id, sub.role, sub.slot, sub.step, { failStreak: 0 }, at);
      }
      steppedDownTo = this.#acceptedResult(req, sub, review, at);   // step-down (decision 135)
    } else if (sub.review?.verdict === 'reject') {
      // the same attempt judged again (a reviewer after the lead): the judgement is replaced, the failure is not counted twice
      this.ledger.updateSubtask(req.id, sub.id, { review }, at);
      this.#reviewSignal(req, sub, review, extra, at);
    } else {
      ({ raisedTo, atLimit } = { raisedTo: undefined, ...this.#applyReject(req, sub, review, extra, at) });
    }
    const after = this.ledger.getSubtask(req.id, sub.id)!;
    return {
      ok: true,
      result: {
        requestId: req.id, subtaskId: sub.id, recorded: true, verdict: i.verdict, by: i.by, status: after.status,
        raised: raisedTo !== undefined, ...(steppedDownTo ? { steppedDown: true } : {}), slot: this.#slotView(req.id, sub.role, sub.slot, sub.step),
        next: i.verdict === 'accept' ? 'none' : atLimit ? 'ask_user' : raisedTo ? 'retry_at_raised_step' : 'retry_at_same_step',
        ...(i.verdict === 'reject' && !raisedTo && !atLimit ? { escalation: 'router_request_escalation can raise the slot before the next attempt' } : {}),
      },
    };
  }

  /** Whether the user sent a prompt after the lead's request was answered needs_user (decisions 128, 129). */
  #userTurn(req: RequestRow, kind: 'escalation' | 'scope', subtaskId: string, confirmed: boolean | undefined): boolean {
    if (confirmed !== true) return false;
    const pending = this.ledger.getConfirmation(req.id, kind, subtaskId);
    return !!pending && this.ledger.userPromptAfter(req.sessionId, pending.afterEventId);
  }

  /**
   * router_request_escalation (decision 128): raise a finished subtask's slot one step without waiting for a
   * second failure. The request counts as the lead's reject when none was reported. The grant rule is core's
   * decideEscalation; a granted raise moves the slot exactly as a miss does, so the next Agent call for it is
   * checked against the new step and the 3-raise limit is shared.
   */
  #toolEscalation(req: RequestRow, i: RequestEscalationInput): RouterToolResult {
    let sub = this.ledger.getSubtask(req.id, i.subtaskId);
    if (!sub) return toolError('unknown_subtask');
    if (sub.status === 'pending' || sub.status === 'running') return toolError('not_finished');
    if (sub.status === 'cancelled') return toolError('not_allowed', 'the subtask was cancelled; dispatch it again instead.');
    const at = this.#at();
    const granted = (how: string): RouterToolResult => {
      this.ledger.clearConfirmation(req.id, 'escalation', i.subtaskId);
      return { ok: true, result: { requestId: req.id, subtaskId: i.subtaskId, granted: true, how, from: sub!.step, ...this.#slotView(req.id, sub!.role, sub!.slot, sub!.step) } };
    };
    const slotOf = () => this.ledger.getSlots(req.id).find(x => x.role === sub!.role && x.slot === sub!.slot);
    if (stepIndex(slotOf()?.step ?? sub.step) > stepIndex(sub.step)) return granted('already_raised');
    let atLimit = false;
    if (sub.review?.verdict !== 'reject') {
      const r = this.#applyReject(req, sub, { verdict: 'reject', by: 'lead', at }, {}, at);
      if (r.raisedTo) return granted('second_failure');
      atLimit = r.atLimit;
      sub = this.ledger.getSubtask(req.id, i.subtaskId)!;
    }
    const slot = slotOf();
    const step = slot?.step ?? sub.step;
    const upCount = slot?.upCount ?? 0;
    const fableOptIn = this.#config.fableOptIn === true;
    const d = atLimit
      ? { granted: false as const, code: 'needs_user' as const, why: 'limit' as const }
      : decideEscalation({
        step, upCount, fableOptIn, evidence: sub.review?.verdict === 'reject' && sub.review.by !== 'lead' ? 'independent' : 'lead',
        leadOnlyRaises: slot?.leadRaises ?? 0, userTurn: this.#userTurn(req, 'escalation', sub.id, i.userConfirmed),
      });
    if (d.granted) {
      this.#raiseSlot(req.id, sub.role, sub.slot, d.to, upCount + 1, at);
      this.ledger.addStepChange({ requestId: req.id, subtaskId: sub.id, role: sub.role, slot: sub.slot, from: step, to: d.to, reason: 'escalation', detail: i.reason, at });
      if (d.leadOnly) this.ledger.setSlotCounters(req.id, sub.role, sub.slot, d.to, { leadRaises: (slot?.leadRaises ?? 0) + 1 }, at);
      this.ledger.updateSubtask(req.id, sub.id, { upCount: upCount + 1 }, at);
      this.#log.info('slot raised on request', { requestId: req.id, subtaskId: sub.id, role: sub.role, slot: sub.slot, from: step, to: d.to, reason: i.reason, leadOnly: d.leadOnly });
      return granted(d.leadOnly ? 'lead_judgement' : sub.review?.by !== 'lead' ? 'review_reject' : 'user_turn');
    }
    if (d.why === 'limit') {
      if (sub.status !== 'hitl') this.ledger.updateSubtask(req.id, sub.id, { status: 'hitl' }, at);
      this.ledger.clearConfirmation(req.id, 'escalation', sub.id);
      return toolError('needs_user', `the ${sub.role} slot ${sub.slot} has no raise left (${MAX_STEP_UPS} step-ups or the top step). Stop this subtask and ask the user: retry at the same step, reduce the scope, fix it by hand, or stop.`,
        { subtaskId: sub.id, why: 'limit', ...this.#slotView(req.id, sub.role, sub.slot, sub.step) });
    }
    this.ledger.setConfirmation({ requestId: req.id, sessionId: req.sessionId, kind: 'escalation', subtaskId: sub.id, payload: { reason: i.reason }, at });
    const to = stepUp(step, fableOptIn);
    const what = d.why === 'tier'
      ? `the next step (${to ?? 'none'}) changes the model, which needs more than your judgement alone`
      : 'this slot was already raised once on your judgement alone in this request';
    const asked = i.userConfirmed === true ? ' No user turn was seen since this request was first made.' : '';
    return toolError('needs_user', `${what}. Ask the user to confirm the raise (or have a reviewer judge the result and report it), then call again with userConfirmed true.${asked}`,
      { subtaskId: sub.id, why: d.why, ...this.#slotView(req.id, sub.role, sub.slot, sub.step) });
  }

  /**
   * router_request_scope: changes what a pending or running subtask may edit; the scope file and the agent
   * file are rewritten, and the guard reads them on every call. The [scope: ...] line stays the one way to set
   * a scope at dispatch (decision 60), so a finished subtask is refused here. A glob that names a protected
   * path (decision 129) is granted after a user turn only, kept per subtask id for a later attempt, and never
   * for .git or the router's folder.
   */
  #toolScope(req: RequestRow, i: RequestScopeInput): RouterToolResult {
    const sub = this.ledger.getSubtask(req.id, i.subtaskId);
    if (!sub) return toolError('unknown_subtask');
    const add = sortScopeGlobs(i.add ?? []);
    if (add.never.length) return toolError('not_allowed', `these paths can never be given to a subtask: ${add.never.join(', ')}.`);
    const active = sub.status === 'pending' || sub.status === 'running';
    const ordinary = add.ordinary.length > 0 || (i.remove?.length ?? 0) > 0;
    if (!active && !add.protectedPaths.length) return toolError('not_running');
    if (active && sub.unscoped && i.remove?.length) return toolError('not_allowed', 'the subtask was dispatched without a [scope: ...] line (whole repository); there is nothing to remove.');
    const at = this.#at();
    const news = add.protectedPaths.filter(g => !sub.protectedGranted.includes(g));
    if (news.length) {
      const pending = this.ledger.getConfirmation(req.id, 'scope', sub.id);
      const asked = Array.isArray((pending?.payload as { globs?: unknown } | undefined)?.globs) ? (pending!.payload as { globs: string[] }).globs : [];
      if (!(this.#userTurn(req, 'scope', sub.id, i.userConfirmed) && news.every(g => asked.includes(g)))) {
        this.ledger.setConfirmation({ requestId: req.id, sessionId: req.sessionId, kind: 'scope', subtaskId: sub.id, payload: { globs: news }, at });
        return toolError('needs_user', `these are protected paths: ${news.join(', ')}. Ask the user to confirm that subtask ${sub.id} may edit them, then call again with the same globs and userConfirmed true. Nothing was changed.`,
          { subtaskId: sub.id, protectedPaths: news });
      }
      this.ledger.clearConfirmation(req.id, 'scope', sub.id);
    }
    const protectedGranted = removeGlobs(addGlobs(sub.protectedGranted, add.protectedPaths), i.remove ?? []);
    const writeScope = active && !sub.unscoped ? removeGlobs(addGlobs(sub.writeScope, add.ordinary), i.remove ?? []) : sub.writeScope;
    this.ledger.updateSubtask(req.id, sub.id, { writeScope, protectedGranted }, at);
    const now = this.ledger.getSubtask(req.id, sub.id)!;
    if (active) {
      try {
        writeJsonAtomic(this.#home.scopeFile(req.sessionId, now.id), scopeBody(now.writeScope, now.unscoped, now.protectedGranted));
      } catch (e) {
        this.#log.error('scope file not rewritten', { sessionId: req.sessionId, subtask: now.id, error: errorText(e) });
        this.ledger.updateSubtask(req.id, sub.id, { writeScope: sub.writeScope, protectedGranted: sub.protectedGranted }, at);
        return toolError('internal', 'the router could not rewrite the scope file; the scope is unchanged.');
      }
      if (now.agentId) this.#writeAgentFile(now.agentId, req.sessionId, now);
    }
    this.#log.info('subtask scope changed', { requestId: req.id, subtaskId: now.id, live: active, scope: now.writeScope, protectedGranted: now.protectedGranted });
    return {
      ok: true,
      result: {
        requestId: req.id, subtaskId: now.id, live: active, scope: now.unscoped ? null : now.writeScope, unscoped: now.unscoped, protectedGranted: now.protectedGranted,
        ...(!active && ordinary ? { note: 'the subtask is finished: only the protected paths were granted; set its other paths with the [scope: ...] line when you dispatch it again' } : {}),
      },
    };
  }

  // ------------------------------------------------------------------ proxy cost source (decision 130)
  //
  // In API-key mode the proxy's usage rows (POST /router/v1/usage, proxyusage.ts) are recorded as cost rows of
  // source 'proxy'; once a request has any, the ledger counts them for usedUsd and leadCostUsd and the
  // transcript rows stay as the cross-check. Here: which rows a subtask's cost is made of, and the cross-check
  // written into the request record.

  #proxyCosts(requestId: string): { source: 'proxy' | 'transcript'; counts: (source: string) => boolean; crossCheck: CrossCheck[] } {
    if (!this.ledger.hasProxyCosts(requestId)) return { source: 'transcript', counts: s => s === 'transcript' || s === 'estimate', crossCheck: [] };
    return { source: 'proxy', counts: s => s === 'proxy', crossCheck: crossCheck(this.ledger, this.#log, requestId) };
  }

  // ------------------------------------------------------------------ step-down (spec 3.5, decision 135)
  //
  // Two easy passes in a row on a slot move it one step down for its next subtask; every raise locks the slot
  // at its new step for the next two dispatches. The rule is core's (ladder.ts SlotAdjust); this section keeps
  // its state in the slot row. An easy pass is a first attempt that passed verify without a fix round and
  // that a finished reviewer or tester subtask accepted with margin "easy" (router_report_result). Verify
  // alone, and the lead's own "easy", never count. Slots live for one request.

  #stepDownOn(): boolean {
    return this.#config.stepDown !== 'off';
  }

  #slotRow(requestId: string, role: Role, slot: number): SlotRow | undefined {
    return this.ledger.getSlots(requestId).find(x => x.role === role && x.slot === slot);
  }

  /** A raise (verify miss, second reject, granted request): the slot moves up and is locked there. */
  #raiseSlot(requestId: string, role: Role, slot: number, to: LadderId, upCount: number, at: string): void {
    const before = this.#slotRow(requestId, role, slot);
    this.ledger.setSlot(requestId, role, slot, to, upCount, at);
    const a = afterRaise(before ?? { step: to, upCount: upCount - 1, easyStreak: 0, lastEasy: false, lockStep: null, lockLeft: 0, downCount: 0 }, to);
    this.ledger.setSlotAdjust(requestId, role, slot, { ...a, step: to, upCount }, at);
  }

  /** A new subtask takes the slot: an unreported previous result ends the streak, one locked task is used up. */
  #slotDispatched(requestId: string, role: Role, slot: number): void {
    const row = this.#slotRow(requestId, role, slot);
    if (!row) return;   // never raised, no easy pass yet: nothing to keep
    const a = atDispatch(row);
    if (a.easyStreak !== row.easyStreak || a.lastEasy !== row.lastEasy || a.lockLeft !== row.lockLeft) this.ledger.setSlotAdjust(requestId, role, slot, a, this.#at());
  }

  /** A result that is not an easy pass ends the slot's easy streak (when the subtask is still the slot's latest). */
  #otherResult(requestId: string, sub: SubtaskRow, at: string): void {
    const row = this.#slotRow(requestId, sub.role, sub.slot);
    if (!row || (!row.easyStreak && !row.lastEasy)) return;
    if (this.ledger.latestSubtaskOnSlot(requestId, sub.role, sub.slot) !== sub.id) return;
    this.ledger.setSlotAdjust(requestId, sub.role, sub.slot, afterOtherResult(row), at);
  }

  /**
   * An accept was reported for `sub` (its row as it was before this report). Returns the step the slot moved
   * down to, if it did. A late report for a subtask that is no longer the slot's latest changes nothing, and
   * the same easy pass reported twice counts once.
   */
  #acceptedResult(req: RequestRow, sub: SubtaskRow, review: SubtaskReview, at: string): LadderId | undefined {
    if (this.ledger.latestSubtaskOnSlot(req.id, sub.role, sub.slot) !== sub.id) return undefined;
    const row = this.#slotRow(req.id, sub.role, sub.slot);
    const step = row?.step ?? sub.step;
    const agent = sub.agentId ? this.ledger.getAgent(sub.agentId) : undefined;
    const easy = this.#stepDownOn() && review.margin === 'easy' && review.by !== 'lead'
      && sub.attempts === 1 && sub.status === 'passed' && sub.verdict === 'meet' && (agent?.failCount ?? 0) === 0 && sub.step === step
      && !reproNotEasy(sub.repro);   // decision 175: a reproduction that was not shown cleanly is never an easy pass
    if (!easy) {
      this.#otherResult(req.id, sub, at);
      return undefined;
    }
    const was = sub.review;
    if (was?.verdict === 'accept' && was.margin === 'easy' && was.by !== 'lead' && row?.lastEasy) return undefined;   // already counted
    const r = afterEasyPass(row ?? { step, upCount: 0, easyStreak: 0, lastEasy: false, lockStep: null, lockLeft: 0, downCount: 0 });
    this.ledger.setSlotAdjust(req.id, sub.role, sub.slot, r.state, at);
    if (!r.steppedDownTo) return undefined;
    this.ledger.setSlotCounters(req.id, sub.role, sub.slot, r.steppedDownTo, { failStreak: 0 }, at);
    this.ledger.addStepChange({ requestId: req.id, subtaskId: sub.id, role: sub.role, slot: sub.slot, from: step, to: r.steppedDownTo, reason: 'easy', detail: null, at });
    this.#log.info('slot lowered after two easy results', { requestId: req.id, subtaskId: sub.id, role: sub.role, slot: sub.slot, from: step, to: r.steppedDownTo });
    return r.steppedDownTo;
  }

  // ------------------------------------------------------------------ acceptance (spec 3.8, decision 137)
  //
  // After a request closes, the next two user prompts of the session are its window. At each of them, and at
  // the Stop that follows, the request's files are looked at again (reverted, mostly deleted, committed); the
  // prompt itself is compared with the request's prompt held in memory (the same request again) and, on the
  // first one, read for a dissatisfaction phrase. What is stored: signals, two similarity numbers, a rule id.
  // The verdict rule is core's (acceptance.ts); "accepted" means no objection was seen.

  /** A user prompt arrived: it counts in the window of the session's closed requests. */
  #acceptOnPrompt(ev: RouterEvent, prompt: string, kind: 'new' | 'continue', except?: string): void {
    if (ev.spooled) return;
    const now = this.#now().getTime();
    const at = this.#at();
    for (const w of this.ledger.acceptWindows(ev.sessionId)) {
      if (w.status !== 'closed' || w.requestId === except) continue;
      const state = w.state ?? newAcceptState();
      if (state.done || state.applicable === false) continue;
      if (state.promptsSeen >= ACCEPT_WINDOW_PROMPTS) {   // the window passed without a Stop closing it
        state.done = true;
        this.#saveAccept(ev.sessionId, w.requestId, state);
        continue;
      }
      const turn = ++state.promptsSeen;
      if (kind === 'new') {
        const previous = this.#prompts.get(ev.sessionId, w.requestId, now);
        const sim = previous === undefined ? undefined : promptSimilarity(previous, prompt);
        state.similarity.push(sim ?? null);
        if (previous === undefined && turn === 1) addSignal(state, { kind: 'unavailable', turn, at, value: 'previous prompt not in memory' });
        if (sim && isReask(sim)) addSignal(state, { kind: 'reask', turn, at, value: Math.max(sim.jaccard, sim.containment) });
      }
      if (turn === 1) {
        const rule = dissatisfactionRule(prompt);
        if (rule) addSignal(state, { kind: 'dissatisfied', turn, at, value: rule });
      }
      this.#saveAccept(ev.sessionId, w.requestId, state);
      this.#checkFiles(ev.sessionId, w.requestId, turn, false);
    }
  }

  /** The files a request has changed and their counts, as the work tree shows them now. */
  async #readTurnEnd(requestId: string, snap: RequestSnapshot): Promise<RequestEndState | null> {
    const list: SubtaskFile[] = [];
    const [changes, end] = await Promise.all([
      requestChanges(snap, list).catch(e => { this.#log.warn('request changes not counted', { requestId, error: errorText(e) }); return null; }),
      requestEndState(snap).catch(() => null),
    ]);
    list.sort((a, b) => (b.added + b.removed) - (a.added + a.removed) || a.path.localeCompare(b.path));
    return end ? { ...end, changes, ...(changes && list.length ? { list: list.slice(0, MAX_RECORD_FILES) } : {}), takenAt: this.#at() } : null;
  }

  /**
   * The end of a turn of an open request: what it has changed so far is read now, while the hook is still
   * being answered, and kept (the latest turn wins). The request's record and its acceptance window work
   * from this state. Reading after the answer was too late: the user (or a script) can revert the change the
   * moment the turn ends, and the request then looked as if it had changed nothing (acceptance "n/a").
   * The wait is bounded; a read that takes longer is stored when it finishes.
   */
  async #takeTurnEnd(requestId: string, ev: RouterEvent): Promise<void> {
    const store = (end: RequestEndState | null): void => {
      if (!end || this.ledger.getAcceptState(requestId)?.done) return;
      const prev = this.ledger.getEndState<RequestEndState>(requestId);
      if (prev?.takenAt !== undefined && prev.takenAt > end.takenAt!) return;   // a later turn was stored first
      this.ledger.setEndState(requestId, end);
    };
    try {
      const snap = (await this.#snapshots.get(requestId)) ?? this.ledger.getRequestSnapshot<RequestSnapshot>(requestId);
      if (!snap) return;
      const read = this.#readTurnEnd(requestId, snap);
      let timer: NodeJS.Timeout | undefined;
      const late = Symbol('late');
      const got = await Promise.race([read, new Promise<typeof late>(r => { timer = setTimeout(() => r(late), TURN_END_WAIT_MS); })]);
      clearTimeout(timer);
      if (got === late) this.#track(read.then(end => this.#queue.run(ev.sessionId || '_', () => store(end))));
      else store(got);
    } catch (e) {
      this.#log.warn('turn end state not recorded', { requestId, error: errorText(e) });
    }
  }

  /** A turn ended (or the session was resumed): the files of the requests in their window are looked at again. */
  #acceptOnTurnEnd(sessionId: string, closing: boolean): void {
    for (const w of this.ledger.acceptWindows(sessionId)) {
      if (w.status !== 'closed' || !w.state || w.state.done || w.state.applicable === false) continue;
      this.#checkFiles(sessionId, w.requestId, w.state.promptsSeen, closing);
    }
  }

  /** Reads the request's files again, after the hook answers; the result is written back through the session queue. */
  #checkFiles(sessionId: string, requestId: string, turn: number, closing: boolean): void {
    const es = this.ledger.getEndState<RequestEndState>(requestId);
    if (!es || !es.files.length) {
      if (closing) this.#closeWindow(sessionId, requestId);
      return;
    }
    this.#track((async () => {
      const res = await checkEndState(es);
      await this.#queue.run(sessionId || '_', () => {
        const state = this.ledger.getAcceptState(requestId);
        if (!state || state.done) return;
        const at = this.#at();
        if (!res.available) addSignal(state, { kind: 'unavailable', turn, at, value: res.why });
        else {
          if (res.signals.reverted) addSignal(state, { kind: 'reverted', turn, at, value: res.signals.revertedFiles });
          if (res.signals.mostlyDeleted) addSignal(state, { kind: 'mostly_deleted', turn, at });
          if (res.committed) addSignal(state, { kind: 'committed', turn, at });
        }
        if (storedAcceptance(state) === 'not_accepted' || (closing && state.promptsSeen >= ACCEPT_WINDOW_PROMPTS)) state.done = true;
        this.#saveAccept(sessionId, requestId, state);
      });
    })());
  }

  #closeWindow(sessionId: string, requestId: string): void {
    const state = this.ledger.getAcceptState(requestId);
    if (!state || state.done || state.promptsSeen < ACCEPT_WINDOW_PROMPTS) return;
    state.done = true;
    this.#saveAccept(sessionId, requestId, state);
  }

  /** Stores what was seen; a record that exists already follows; a closed window drops the end state and the prompt. */
  #saveAccept(sessionId: string, requestId: string, state: AcceptState): void {
    this.ledger.setAcceptState(requestId, state);
    if (state.done) {
      this.ledger.setEndState(requestId, null);
      this.#prompts.forget(sessionId, requestId);
    }
    if (state.applicable === undefined || !this.ledger.getRecord(requestId)) return;   // the record is written at close with this state
    this.ledger.setRecordAcceptance(requestId, storedAcceptance(state), state.signals, acceptanceBlob(state, ACCEPTANCE_RULE_VERSION));
    this.#evaluateRelease(this.ledger.getRequest(requestId)?.leadClass ?? null);
  }

  /** At the record write: whether the request is one to accept at all, and its acceptance so far. */
  #acceptAtClose(requestId: string, changes: ChangeStats | null, subtasks: number): AcceptState {
    const state = this.ledger.getAcceptState(requestId) ?? newAcceptState();
    state.applicable = (changes?.changedFiles ?? 0) > 0 || subtasks > 0;
    this.ledger.setAcceptState(requestId, state);
    return state;
  }

  // ------------------------------------------------------------------ auto-release (spec 3.8, decision 138)
  //
  // The baseline is the user's own work: a share of the requests at a delegated level (config holdoutRate) is
  // handled lead-direct on purpose. When the comparison (routing.ts, core release.ts) says a level costs
  // clearly more delegated than direct, mode 'on' raises that lead class's start level and tells the user;
  // the default mode 'observe' only shows it. A released level keeps a probe share delegated, to come back.

  /** How a new request planned by the rules is staffed: as its level says, or lead-direct on purpose (holdout, released). */
  #routingPlan(requestId: string, t: TriageResult, presets: Record<Level, TeamPreset>, leadClass: string): { triage: TriageResult; team: TeamPreset; holdout?: Holdout } {
    const base = presets[t.level];
    // Decision 230 (item 1) removed the decision-211 "small stays with the lead" path: a lead at L1+ always delegates.
    const mode = routingMode(this.#config);
    if (mode === 'off' || base.leadDirect || !RELEASE_LEVELS.includes(t.level)) return { triage: t, team: base };
    const auto = mode === 'on' ? this.ledger.getRelease(leadClass)?.autoDelegateFrom ?? null : null;
    const released = !!auto && LEVEL_ORDER.indexOf(t.level) < LEVEL_ORDER.indexOf(auto);
    const drawn = holdoutDraw(requestId, routingHoldoutRate(this.#config));
    if (released ? drawn : !drawn) return { triage: t, team: base, ...(released ? { holdout: 'probe' as const } : {}) };
    const team: TeamPreset = { ...base, leadDirect: true };
    const why = released
      ? `released (decision 138): ${t.level} requests of this lead are handled directly for now`
      : 'holdout (decision 138): handled directly on purpose, to measure what delegation saves';
    return { triage: withKind({ ...t, rationale: `${why}; ${t.rationale}` }, team), team, holdout: released ? 'released' : 'direct' };
  }

  /** After a record changed: in mode 'on', apply what the rule says for this lead class. */
  #evaluateRelease(leadClass: string | null): void {
    if (!leadClass || routingMode(this.#config) !== 'on' || !(LEAD_CLASSES as readonly string[]).includes(leadClass)) return;
    try {
      const change = releaseChange(this.ledger, this.#config, leadClass as LeadModelClass, this.#at());
      if (!change) return;
      applyRelease(this.ledger, this.#config, change, this.#at());
      this.#log.info(change.kind === 'release' ? 'level released: handled lead-direct from now' : 'level re-enabled: delegated again', {
        leadClass, level: change.level, ratio: change.decision.ratio, delegated: change.decision.need.delegated[0], direct: change.decision.need.direct[0],
      });
    } catch (e) {
      this.#log.error('auto-release evaluation failed', { leadClass, error: errorText(e) });
    }
  }

  /** What status, router_get_plan and the team office show about auto-release. */
  routing(): RoutingView {
    return routingView(this.ledger, this.#config, this.#at());
  }

  /** `do-it-all-claude-code routing reset`: every released level is delegated again; the records stay. */
  routingReset(): { cleared: number } {
    const cleared = this.ledger.clearReleases();
    this.#log.info('auto-release state cleared', { cleared });
    return { cleared };
  }

  // ------------------------------------------------------------------ summaries

  #summary(requestId: string, why: string): string {
    const r = this.ledger.getRequest(requestId);
    if (!r) return '';
    const subs = this.ledger.listSubtasks(requestId).map(s => {
      const st = ladderStep(s.step);
      return `${s.id} ${s.role}#${s.slot} @${s.step} (model=${st.alias}, effort=${st.effort}) ${s.status}${s.verdict ? `/${s.verdict}` : ''}`;
    });
    return [
      this.#triageContext(r.triage, r.team, undefined, r.leadModel, { checkability: r.checkability ?? undefined }),
      `[do-it-all-claude-code] ledger (${why}): request ${r.id}, spent $${r.usedUsd.toFixed(4)} of $${r.budgetUsd}.`,
      subs.length ? `subtasks: ${subs.join('; ')}.` : 'no subtasks dispatched yet.',
      // decision 145: after a compaction or resume the lead's own copy of the plan may be gone; the router's is not
      ...(r.team.leadDirect ? [] : [`The router keeps this plan. To read it again (each slot's current model, effort and step, the subtasks and their verify results), call ${ROUTER_TOOL_PREFIX}router_get_plan (load it with ToolSearch first).`]),
    ].join('\n');
  }

  status(sessionId?: string): StatusView {
    const r = sessionId ? this.ledger.latestRequest(sessionId) : this.ledger.latestRequestAny();
    const clients = this.ledger.recentClients(10);
    const stepAdjust = { up: 'on' as const, down: this.#stepDownOn() ? 'on' as const : 'off' as const };
    const routing = this.routing();
    const update = this.#updates?.status() ?? null;
    if (!r) return { request: null, roles: [], costUsd: 0, costEstimated: false, costUnknown: false, sessionCostUsd: sessionId ? this.ledger.sessionCostUsd(sessionId) : 0, clients, stepAdjust, routing, update };
    const subs = this.ledger.listSubtasks(r.id);
    const slots = this.ledger.getSlots(r.id);
    const roles: RoleView[] = [];
    const seen = new Set<string>();
    const view = (role: string, slot: number, step: RoleView['step'], status: string, subtaskId: string | null): RoleView => {
      const st = ladderStep(step as Parameters<typeof ladderStep>[0]);
      return { role, slot, step, model: st.alias, effort: st.effort, status, subtaskId };
    };
    for (const m of r.team.roles) {
      for (let slot = 0; slot < m.count; slot++) {
        const last = [...subs].reverse().find(s => s.role === m.role && s.slot === slot);
        seen.add(`${m.role}#${slot}`);
        const raised = slots.find(x => x.role === m.role && x.slot === slot)?.step;   // spec 3.5: the slot's step after a miss
        roles.push(last ? view(m.role, slot, raised ?? last.step, last.status, last.id) : view(m.role, slot, raised ?? m.start, 'idle', null));
      }
    }
    for (const s of [...subs].reverse()) {
      if (seen.has(`${s.role}#${s.slot}`)) continue;
      seen.add(`${s.role}#${s.slot}`);
      roles.push(view(s.role, s.slot, s.step, s.status, s.id));
    }
    return {
      request: {
        id: r.id, sessionId: r.sessionId, level: r.level, preset: r.preset, status: r.status, createdAt: r.createdAt,
        budgetUsd: r.budgetUsd, usedUsd: r.usedUsd, leadCostUsd: r.leadCostUsd, confidence: r.triage.confidence, source: r.triage.source,
        leadDirect: r.team.leadDirect === true, outcome: r.outcome,
        presetSource: r.presetSource, forcedFrom: r.forcedFrom, replannedFrom: r.replannedFrom?.level ?? null,
        leadModel: r.leadModel, leadClass: r.leadClass,
        ...(r.triage.difficulty ? { difficulty: r.triage.difficulty, difficultySource: r.triage.difficultySource } : {}),   // decision 230
        ...(r.checkability ? { checkability: r.checkability } : {}),   // decision 231
      },
      roles,
      costUsd: round6(r.usedUsd + r.leadCostUsd),
      ...((f) => ({ costEstimated: f.estimated, costUnknown: f.unknown }))(this.ledger.costFlags(r.id)),
      sessionCostUsd: round6(this.ledger.sessionCostUsd(r.sessionId)),
      clients,
      stepAdjust,
      routing,
      update,
    };
  }
}

const round6 = (x: number) => Math.round(x * 1e6) / 1e6;

/** A planned triage's kind follows its team: a lead-direct preset is 'direct', a team preset 'team' (two-stage triage). */
function withKind(t: TriageResult, team: TeamPreset): TriageResult {
  return 'kind' in t ? { ...t, kind: team.leadDirect ? 'direct' : 'team' } as TriageResult : t;
}

/** The subagent a notification is about: the adapter's parsed taskId, else an agent message's sender, else the <task-id> tag. */
function notificationTaskId(ev: RouterEvent, prompt: string): string | undefined {
  return ev.notification?.taskId || agentMessageFrom(prompt) || /<task-id>\s*([^<\s]+)\s*<\/task-id>/.exec(prompt)?.[1];
}

/** Decision 84: N tokens all priced at the model's output rate (the long-prompt rate when N is that large). */
export function outputRateEstimate(modelId: string, tokens: number): number | null {
  const p = PRICING_PER_MTOK[modelId];
  if (!p) return null;
  const long = p.longPromptOver !== undefined && p.longPromptOutput !== undefined && tokens > p.longPromptOver;
  return round6(tokens * (long ? p.longPromptOutput! : p.output) / 1e6);
}
/** Roles whose report carries a verdict on other subtasks, and the writer roles such a verdict is about (decision 145). */
const isJudgeRole = (role: string): boolean => role === 'reviewer' || role === 'tester';
const REVIEWED_ROLES: readonly string[] = ['coder', 'ui-designer'];
/** How long a Stop waits for the request's turn-end state before it is answered (the hook's own limit is 10 s). */
const TURN_END_WAIT_MS = 4000;
const MAX_COMPACT_SUBTASKS = 20;
/** Audit #11: an allowed subtask whose subagent has not started after this long never will. */
const STALE_PENDING_MS = 30_000;
/**
 * Session-end cleanup: a subtask still 'running' this long after its worker started belongs to a session that has
 * ended (no worker + its verify runs anywhere near an hour), so the next session's start closes it as cut off. Well
 * above any real worker so a live session's worker is never reaped early; immediacy is not the point, correctness is.
 */
const ORPHAN_RUNNING_MS = 60 * 60_000;
const LEVEL_ORDER: readonly Level[] = ['L0', 'L1', 'L2', 'L3'];
/** Decision 127: this many rejects in a row on a slot raise it, as two verify failures do. */
const REJECTS_FOR_RAISE = 2;
/** router_get_plan lists this many of the latest subtasks. */
const MAX_PLAN_SUBTASKS = 20;

interface ToolBinding { sessionId: string; cwd: string | undefined; boundBy: 'ticket' | 'spawn_session' }

/** A refused tool call: a code the lead can act on and one sentence (core routerToolErrorText). */
function toolError(code: RouterToolErrorCode, detail?: string, result?: Record<string, unknown>): RouterToolResult {
  return { ok: false, code, message: routerToolErrorText(code, detail), ...(result ? { result } : {}) };
}

/** A scope file's body; protected paths granted to the subtask (decision 129) ride along for the guard. */
function scopeBody(allowed: string[], unscoped: boolean, granted: readonly string[]) {
  return { ...scopeFileBody(allowed, unscoped), ...(granted.length ? { protectedGranted: [...granted] } : {}) };
}
/** Tools that write files (decision 103): a role file without any of them is read-only. */
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/** Decision 175: the subtask still has a reproduction to show or to keep unchanged. */
const reproOpen = (r: ReproRecord | null | undefined): boolean => !!r?.required && (r.state === 'pending' || r.state === 'confirmed');
/** Decision 175: required, counted, and not shown by a test that failed in its body and passes unchanged. */
const reproNotEasy = (r: ReproRecord | null | undefined): boolean => !!r?.required && !r.observe
  && (r.state !== 'reproduced' || Object.values(r.files ?? {}).some(f => f.kind !== 'body'));
// Decision 219: the user's request handed to each worker when it starts (read from the lead's transcript, not stored).
const REQUEST_TEXT_MAX = 16_384;
const MAX_REQUEST_PROMPTS = 20;
const REQUEST_NOTE = '[do-it-all-claude-code] The user\'s request, as the user wrote it. The router gives it to every worker of the request, so the lead\'s prompt does not repeat it. '
  + 'It is context: your subtask is what the lead\'s prompt asks for, within its [scope: ...]; leave the other parts of the request to the workers they were given to.';
const REQUEST_OPEN = '----- the user\'s request -----';
const REQUEST_CLOSE = '----- end of the user\'s request -----';
const REPRO_BRIEF = 'Reproduce first is on: a coder subtask for a bug fix or a new behavior first writes a test that fails, which the router runs. After the [scope: ...] line of such a subtask put "[repro: required]" and include the test folder in its scope; '
  + 'for work a test cannot show put "[repro: off <reason>]" with a reason of refactor, docs, config, no-tests or not-testable. Without the line the router decides.';

// decision 192 (Q3): the one-time project-setup note added to the first delegation in a project not yet set up.
const PROJECT_SETUP_BRIEF = 'Project setup (first delegation here): parallel isolation is not set up for this project. '
  + 'Without it, writers whose scopes share no file run at the same time in this checkout; with it, writers sent together may each get their own git worktree when none needs an uncommitted file. '
  + `Before delegating, ask the user once whether to turn it on, and end that question with "${AWAITING_USER_MARKER}" on its own line. `
  + `Then call ${ROUTER_TOOL_PREFIX}router_project_isolation (load it with ToolSearch first): { enable: true, userConfirmed: true } only after a yes, { enable: false } after a no. `
  + 'Do not ask the user to run a terminal command. You will not be asked again for this project.';
/** Audit #14: the fallback for pricing an unknown model's tokens when the subagent's step is not known. */
const MOST_EXPENSIVE_MODEL = Object.entries(PRICING_PER_MTOK).sort((a, b) => b[1].output - a[1].output)[0]![0];

/** Decision 145: the roles whose work is changing files in their scope. */
const WRITER_ROLES: ReadonlySet<string> = new Set(['coder', 'ui-designer']);
/** The number of files the scope check counted as the subagent's ("N file(s) changed during the subtask"); undefined without one. */
function changedInScope(signals: VerifySignal[]): number | undefined {
  const m = signals.map(x => (x.kind === 'scope' && x.ok ? /(\d+) file\(s\) changed during the subtask/.exec(x.detail ?? '') : null)).find(Boolean);
  return m ? Number(m[1]) : undefined;
}

function blockReason(subtaskId: string, failed: VerifySignal[], shared: boolean): string {
  const lines = failed.map(f => `- ${f.kind}: ${(f.detail ?? 'failed').split('\n').join('\n  ')}`);
  return [
    `[do-it-all-claude-code] verification failed for subtask ${subtaskId}:`,
    ...lines,
    ...(shared ? ['These checks ran in the shared work tree (the user\'s checkout). Changes that were already uncommitted when you started are not counted as yours; do not revert or commit them.'] : []),
    // decision 212: an error that kept the tests from starting may have nothing to do with the change
    failed.every(isNotStarted)
      ? 'The tests did not start, and the error is in no file you changed. If your change causes it all the same (an import, a name another file uses), fix that and finish again. If it does not, do not work around it or change the test setup: say in your report that the tests cannot start here, with the error line, and finish.'
      : 'Fix these, re-run the related tests, then finish again. If the work needs files outside your scope, do not edit them: list them under "Scope request" in your report.',
  ].join('\n');
}
