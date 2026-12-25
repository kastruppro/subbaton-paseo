import { z } from "zod";
import { createHash } from "node:crypto";
import { ReloadLedger } from "./reload-ledger.js";
import type { ActionResult } from "../shared/contracts.js";
import {
  activePhases,
  handoffProviders,
  handoffStateSchema,
  paseoProviderId,
  type Handoff,
  type HandoffProvider,
  type HandoffSettings,
  type HandoffState,
} from "../shared/handoff.js";

// Idle-aware coordinated handoff (phase 6b part 2). It waits until every affected Paseo agent of the
// provider is idle, lets the CLI switch (agy: --stop-agy stops the idle agy runtimes), then reopens
// the affected agents with agent.reload(). It never interrupts a running turn on purpose, never
// reopens with agent.refresh() (only read, to see whether one agent is archived), never touches Claude agents or terminal sessions, and persists every
// phase so a Paseo restart resumes or reports safely.

export interface AgentSnapshot {
  id: string;
  provider: string;
  status: string;
  activeTurn: boolean;
}
/** The only agent operations the coordinator uses. There is deliberately no way to reopen with refresh(). */
export interface AgentPort {
  /** Live agents only (never archived ones). An agent missing here is not proven gone. */
  list(): Promise<AgentSnapshot[]>;
  /** true only when Paseo positively reports this agent as archived (read only). */
  isArchived?(id: string): Promise<boolean>;
  reload(id: string): Promise<void>;
  /** Only the limited-agent continuation sends a message (one explicit continuation, never a replay). */
  send?(id: string, text: string): Promise<void>;
}
/**
 * notAllowed: an agy process outside the --only-pids list ran, nothing changed. notRun: auto run-once did nothing.
 * stopNotHeld: agy did not stop and the CLI guarantees that no login was written. stoppedFailed: anything else that
 * failed after a stop.
 */
export type SwitchKind = "switched" | "unchanged" | "refused" | "notAllowed" | "notRun" | "stoppedFailed" | "stopNotHeld" | "stoppedNoSwitch" | "uncertain" | "busy";
export interface SwitchOutcome {
  kind: SwitchKind;
  code: string;
  message: string;
  transaction?: string;
  daemonOutcome?: string | null;
  /** agy auto run-once: the CLI's 15-minute hold after a failed stop (Unix seconds). */
  retryAt?: number;
  /** stoppedNoSwitch: a stopped session had no saved conversation ID, so its agent may restart without its thread. */
  manualResumeRequired?: boolean;
}
/** One agy process as the CLI reports it; ancestors is null when the CLI gives no ancestry. */
export interface AgyProcessInfo {
  pid: number;
  kind: string;
  /** Parent first, up to launchd; executable is the CLI-reported basename (null when unreadable). */
  ancestors: { pid: number; executable: string | null }[] | null;
  /** True only when the chain reached PID 1, so a missing Paseo PID really means "not Paseo's". */
  complete: boolean;
}
export interface SwitchOptions {
  /** agy: stop exactly these PIDs (all of them Paseo's); the CLI refuses if any other agy runs. */
  onlyPids?: number[];
  /** Codex: pass --restart-daemon. */
  restartDaemon?: boolean;
}
export interface HandoffCli {
  agyProcesses(): Promise<{ ok: true; processes: AgyProcessInfo[] } | { ok: false }>;
  switchAccount(provider: HandoffProvider, target: string, options: SwitchOptions): Promise<SwitchOutcome>;
  events(since: number | null): Promise<{ ok: true; events: { id?: string; transaction?: string; target?: string; at: number; provider: string; kind: string }[] } | { ok: false }>;
  knownAccount(provider: HandoffProvider, target: string): { alias: string } | null;
  /** Before a manual switch, while still waiting: may read the status. null: the target can be switched to. */
  checkTarget(provider: HandoffProvider, target: string): Promise<SwitchOutcome | null>;
  /** agy auto plan: whether running agy processes are the only blocker of an automatic switch. */
  agyAutoPlan(): Promise<{ ok: true; blockedOnlyByProcesses: boolean; target: string | null; renewalOnly?: boolean } | { ok: false }>;
  /** agy auto run-once --stop-agy --only-pids. */
  agyAutoRunOnce(onlyPids: number[]): Promise<SwitchOutcome>;
  /** codex processes daemonRestartPending; busy: ask again later; null when unknown. */
  codexDaemonPending(): Promise<boolean | "busy" | null>;
  /** codex daemon restart: restarted, failed, pending, unknown or busy. */
  codexDaemonRestart(): Promise<string>;
}
export interface HandoffStore {
  load(): Promise<unknown | null>;
  save(state: HandoffState): Promise<void>;
  /** Moves an unreadable or unsupported state file aside; returns its new name. */
  setAside?(): Promise<string | null>;
}
export interface CoordinatorOptions {
  /** PID of the Paseo daemon, the process that spawns agents (see paseoAnchorPid); null: none known. */
  paseoAnchor?: number | null;
  listTimeoutMs?: number;
  reloadTimeoutMs?: number;
  /** How long request/control wait for a running step before answering busy. */
  fastWaitMs?: number;
  /** One line per decision; the plugin's stdout shows in `paseo plugin logs subbaton`. */
  log?: (line: string) => void;
}
const withTimeout = <T>(work: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    (timer as { unref?: () => void }).unref?.();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

/**
 * Review RH1: the process that spawns Paseo's agents. Paseo forks each plugin server from the daemon
 * with an IPC channel (server/plugins/runtime.js in Paseo 0.15), so a forked plugin's parent is the
 * daemon. Without that channel the plugin would run inside the daemon itself. A parent of PID 1
 * means the daemon is gone. The anchor is still verified by its executable name before it is used.
 */
export function paseoAnchorPid(own: { pid: number; ppid: number; forked: boolean } = { pid: process.pid, ppid: process.ppid, forked: typeof process.send === "function" }): number | null {
  const pid = own.forked ? own.ppid : own.pid;
  return Number.isInteger(pid) && pid > 1 ? pid : null;
}
/**
 * Executable basenames of the Paseo daemon as the CLI reports them (proc_pidpath). The desktop app's
 * daemon runs as "Paseo Helper" (its title "Paseo Daemon" is not the executable). Shells, tmux,
 * terminal apps, launchd and a generic "node" are never accepted; a daemon run another way fails closed.
 */
export const paseoDaemonExecutables = ["Paseo Helper", "Paseo"];
/**
 * Review RH3: shells, multiplexers and terminal apps. One of these between an agy process and the
 * daemon means a person started it (for example in a Paseo terminal pane), so it is not an agent's.
 * Compared case-insensitively; a login shell's leading "-" is ignored.
 */
const interactiveExecutables = new Set(
  [
    "sh", "bash", "zsh", "fish", "dash", "ksh", "mksh", "tcsh", "csh", "nu", "xonsh", "elvish", "pwsh", "powershell",
    "tmux", "screen", "zellij", "abduco", "dtach", "mosh-server", "sshd", "login", "su", "sudo", "script",
    "terminal", "iterm2", "ghostty", "kitty", "alacritty", "wezterm", "wezterm-gui", "hyper", "warp", "stable", "tabby", "rio",
  ],
);
const interactive = (name: string) => interactiveExecutables.has(name.replace(/^-/, "").toLowerCase());
/** Not running a turn and safe to reload: idle, and for Codex also an agent that stopped in an error (for example a usage limit). */
const reloadable = (provider: HandoffProvider, a: AgentSnapshot) => a.status === "idle" || (provider === "codex" && a.status === "error" && !a.activeTurn);
/** After agy sessions were stopped for renewal without a switch, no further renewal-only stop for this long. */
export const AGY_RENEW_HOLD_SECONDS = 30 * 60;
/** The CLI's own hold after a failed stop, used if its answer names none. */
const AGY_STOP_HOLD_SECONDS = 15 * 60;
const NOT_SWITCHED = "The switch did not happen: agy did not stop, and the login is unchanged. ";
export const handoffLogPrefix = "[subbaton] handoff:";
const shortId = (id: string) => id.slice(0, 8);
const shortKey = (key: string) => (key.length > 40 ? key.slice(0, 40) + "…" : key);
const countByStatus = (agents: AgentSnapshot[]) => {
  const counts = { idle: 0, error: 0, running: 0, closed: 0, other: 0 };
  for (const a of agents) {
    if (busyStatus(a)) counts.running++;
    else if (a.status === "idle") counts.idle++;
    else if (a.status === "error") counts.error++;
    else if (a.status === "closed") counts.closed++;
    else counts.other++;
  }
  return counts;
};
/** A closed Codex agent starts on whichever login is active when it is opened; a closed agy agent is simply not running. */
const closedNote = (provider: string) => (provider === "codex" ? "(closed: not loaded, starts on the new login when opened)" : "(closed: not running)");
const agentCount = (n: number) => `${n} ${n === 1 ? "agent" : "agents"}`;
const goneNote = (n: number) => `${n} ${n === 1 ? "agent is" : "agents are"} archived, so there is nothing left to reopen for ${n === 1 ? "it" : "them"}.`;
/** A Codex handoff without a target follows a switch that already happened. */
const cancelMessage = (h: Handoff) =>
  h.provider === "codex" && h.target === null
    ? `Cancelled. The login had already changed; no agent was reloaded${h.restartDaemon ? " and the daemon was not restarted" : ""}.`
    : "Cancelled before anything changed.";
/** Only a wait for a running turn means busy agents; otherwise say what the last wait was about. */
const expiryMessage = (h: Handoff) => {
  // A reload-only handoff never expires, so a Codex one without a target is a daemon restart after a switch.
  const nothing = h.provider === "codex" && h.target === null ? "No agent was reloaded and the daemon was not restarted." : "Nothing was switched or reopened.";
  if (h.code === "turnRunning") return `Agents stayed busy until the wait ended. ${nothing}`;
  const reason = h.code === "queued" || h.code === "daemonPending" ? "" : ` Last reason for waiting: ${h.message}`;
  return `The wait ended. ${nothing}${reason}`.slice(0, 512);
};
const MANUAL_RESUME_NOTE = " A stopped session had no saved conversation ID (no saved conversation), so that agent may start without its thread.";
/** A Codex handoff that already switched and only waits to reload running agents one by one may be taken over by a newer switch. */
const supersedable = (h: Handoff | null) => !!h && h.provider === "codex" && h.phase === "reopening";
/** A Codex handoff that only reloads after a switch that already happened: it has no waiting deadline. */
const reloadOnly = (h: Handoff) => h.provider === "codex" && h.target === null && !h.restartDaemon;
/** Such a handoff still waiting for the agent API; a newer switch in the event log must still be seen. */
const waitingReload = (h: Handoff | null) => !!h && h.phase === "waiting" && reloadOnly(h);
const busyStatus = (a: AgentSnapshot) => a.activeTurn || a.status === "running" || a.status === "initializing";
const terminal = (h: Handoff | null) => !h || !(activePhases as readonly string[]).includes(h.phase);
/** After a verified switch (or an owner's Reopen) a reload that failed is retried; the login is known. */
const reloadRetryable = (h: Handoff) => h.phase === "failed" && (h.code === "reopenFailed" || h.code === "reopenTimeout");
const REOPEN_RETRY_SECONDS = 5 * 60;
const REOPEN_GIVE_UP_SECONDS = 60 * 60;
const ok = (code: string, message: string): ActionResult => ({ outcome: "success", code, message });
const refuse = (code: string, message: string): ActionResult => ({ outcome: "error", code, message });

export class HandoffCoordinator {
  private state: HandoffState = { schemaVersion: 1, handoffs: { codex: null, agy: null }, eventWatermark: null, handledSwitches: [], notice: null };
  private ready: Promise<void> | null = null;
  /** The state in memory is not on disk yet: the next call writes it before anything else runs. */
  private unsaved = false;
  private chain: Promise<unknown> = Promise.resolve();
  /** Handoffs whose agy sessions were stopped for renewal without a switch (only the final message differs). */
  private noSwitch = new Map<string, boolean>();
  private lastEventPoll = -Infinity;
  private lastAgyPlan = -Infinity;
  /** When each ended handoff's agents were last checked for archiving (memory only, so a restart looks at once). */
  private lastGoneLook = new Map<string, number>();
  /** Agents (`<handoff>|<agent>`) whose reload has failed, and when each handoff's current failed ones began to wait (memory only). */
  private failedBefore = new Set<string>();
  private failedFrom = new Map<string, number>();
  /** No renewal-only agy run before this time (Unix seconds); set after a stoppedNoSwitch. */
  private agyRenewHoldUntil = -Infinity;
  private lastDaemonAttempt = -Infinity;
  private queuedTick: Promise<void> | null = null;
  private tickPort: AgentPort | null = null;
  agentApiSeen = false;
  /** Called once per verified Codex switch with a known identity (account = switch target, when known). */
  /** Shared with the limited-agent recovery: one reload per Codex agent per adopted switch. */
  ledger = new ReloadLedger(() => this.now());
  onCodexAdopted: ((switchKey: string, account: string, switchedAt: number | null) => void) | null = null;
  private paseoAnchor: number | null;
  private listTimeoutMs: number;
  private reloadTimeoutMs: number;
  private fastWaitMs: number;
  private logLine: (line: string) => void;
  /** Lines logged once per handoff/agent, and per-handoff counts for the "reopen finished" line (memory only). */
  private logged = new Set<string>();
  private stats = new Map<string, { closed: number; byRecovery: number }>();
  /** Log lines carry the prefix, short agent ids and switch keys only (never prompts, tokens or agent output). */
  private say(message: string) {
    try {
      this.logLine(`${handoffLogPrefix} ${message}`);
    } catch {
      // logging never changes a decision
    }
  }
  private sayOnce(key: string, message: string) {
    if (this.logged.has(key)) return;
    if (this.logged.size > 2000) this.logged.clear();
    this.logged.add(key);
    this.say(message);
  }

  constructor(
    private cli: HandoffCli,
    private store: HandoffStore,
    private settings: () => Promise<HandoffSettings>,
    private now: () => number = () => Date.now() / 1000,
    private newId: () => string = () => crypto.randomUUID(),
    options: CoordinatorOptions = {},
  ) {
    const anchor = options.paseoAnchor === undefined ? paseoAnchorPid() : options.paseoAnchor;
    this.paseoAnchor = anchor !== null && Number.isInteger(anchor) && anchor > 1 ? anchor : null;
    this.listTimeoutMs = options.listTimeoutMs ?? 10_000;
    this.reloadTimeoutMs = options.reloadTimeoutMs ?? 60_000;
    this.fastWaitMs = options.fastWaitMs ?? 2_000;
    this.logLine = options.log ?? ((line) => console.log(line));
  }

  /**
   * Loads persisted state once. A handoff interrupted while the CLI switch ran becomes uncertain. It never writes:
   * the status RPC calls it outside the queue, and only serial() writes (also what an earlier write failed to).
   */
  init(): Promise<void> {
    this.ready ??= (async () => {
      let raw: unknown = null;
      let unreadable = false;
      try {
        raw = await this.store.load();
      } catch {
        unreadable = true;
      }
      const parsed = handoffStateSchema.safeParse(raw);
      if (parsed.success) this.state = parsed.data;
      let changed = !parsed.success && raw !== null;
      if (unreadable || (!parsed.success && raw !== null)) {
        // Review L3: never interpret it, but keep it and tell the owner a handoff may have been cut off.
        let kept: string | null = null;
        try {
          kept = (await this.store.setAside?.()) ?? null;
        } catch {
          kept = null;
        }
        this.state.notice = {
          code: "stateUnreadable",
          message: `The saved handoff state could not be read${kept ? ` and was kept as ${kept}` : ""}. A handoff may have been interrupted: check the active Codex/agy account with the SubBaton CLI on the Mac and reopen closed agents from Paseo if needed.`,
        };
        changed = true;
      }
      for (const provider of handoffProviders) {
        const h = this.state.handoffs[provider];
        // After a restart an agent that was already tried keeps the hour it has.
        if (h) for (const id of h.phase === "failed" ? h.affected : h.failedReopen) this.failedBefore.add(`${h.id}|${id}`);
        if (h?.phase === "switching") {
          this.update(h, {
            phase: "uncertain",
            code: "interrupted",
            message:
              "Paseo restarted while the SubBaton switch was running. Check the active account and pending recovery with the SubBaton CLI on the Mac, then use Reopen agents.",
          });
          changed = true;
        }
      }
      if (this.state.eventWatermark === null) {
        this.state.eventWatermark = this.now();
        changed = true;
      }
      this.unsaved = changed;
    })();
    return this.ready;
  }
  private update(h: Handoff, patch: Partial<Handoff>) {
    // A stop that did not hold switched nothing: however the reopening goes, it says so and is never "done".
    if (h.stopNotHeld) {
      if (patch.phase === "done") patch.phase = "failed";
      if (patch.code === "completed") patch.code = "stopFailed";
      if (patch.message !== undefined) patch.message = NOT_SWITCHED + patch.message;
    }
    Object.assign(h, patch, { updatedAt: this.now() });
  }
  private async flush() {
    if (this.unsaved) await this.persist();
  }
  private async persist() {
    this.unsaved = true;
    await this.store.save(this.state);
    this.unsaved = false;
  }
  /** Serialises every state change: single flight per provider and across ticks/requests. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    // Nothing runs (and so no CLI) before an earlier failed write is on disk.
    const run = this.chain.then(() => this.init()).then(() => this.flush()).then(work);
    this.chain = run.catch(() => undefined);
    return run;
  }
  /** Owner actions answer busy instead of hanging behind a long or stuck step (review L2). */
  private async fast<T>(work: () => Promise<T>, busy: T): Promise<T> {
    let abandoned = false;
    let started = false;
    const run = this.serial(async () => {
      if (abandoned) return busy;
      started = true;
      return work();
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), this.fastWaitMs);
      (timer as { unref?: () => void }).unref?.();
    });
    const first = await Promise.race([run, wait]);
    clearTimeout(timer);
    if (first === "timeout" && !started) {
      abandoned = true;
      return busy;
    }
    return run;
  }

  status() {
    return { handoffs: { ...this.state.handoffs }, agentApi: this.agentApiSeen, notice: this.state.notice };
  }
  hasActive() {
    return handoffProviders.some((p) => !terminal(this.state.handoffs[p]));
  }

  request(provider: HandoffProvider, target: string): Promise<{ result: ActionResult; handoff: Handoff | null }> {
    const busy = { result: refuse("busy", "The handoff coordinator is busy (a switch or reopen is running). Retry shortly."), handoff: this.state.handoffs[provider] };
    return this.fast(async () => {
      const current = this.state.handoffs[provider];
      // A Codex handoff that is only reloading running agents one by one does not block a new request: the new one
      // takes over (its own ledger key reloads every agent onto the new login).
      if (!terminal(current) && !supersedable(current))
        return { result: refuse("busy", "A handoff for this provider is already in progress."), handoff: current };
      if (this.agyStillClosed(current))
        return { result: refuse("agentsStillClosed", "Agents from the last agy handoff are still closed. Use Reopen agents or Dismiss first."), handoff: current };
      const account = this.cli.knownAccount(provider, target);
      if (!account)
        return { result: refuse("unknownAccount", "Reload status and choose a known saved account."), handoff: current };
      const settings = await this.settings();
      const now = this.now();
      const handoff: Handoff = {
        id: this.newId(),
        provider,
        target,
        targetAlias: account.alias,
        trigger: "manual",
        restartDaemon: provider === "codex" && settings.restartCodexDaemon,
        phase: "waiting",
        requestedAt: now,
        deadline: now + settings.idleWaitMinutes * 60,
        updatedAt: now,
        waitingFor: 0,
        code: "queued",
        message: "Waiting until every Paseo agent of this provider is idle.",
        affected: [],
        reopened: [],
        failedReopen: [],
        daemonOutcome: null,
        switchKey: null,
        switchedAt: null,
        switchTarget: null,
      };
      this.state.handoffs[provider] = handoff;
      try {
        await this.persist();
      } catch (error) {
        // The owner sees this request fail, so it must not run later, nor cost the reload it would have taken over.
        this.state.handoffs[provider] = current;
        throw error;
      }
      if (current && !terminal(current)) this.supersede(current, true);
      return { result: ok("queued", "The switch runs as soon as every affected Paseo agent is idle."), handoff };
    }, busy);
  }

  control(provider: HandoffProvider, action: "cancel" | "reopen" | "dismiss") {
    const busy = { result: refuse("busy", "The handoff coordinator is busy (a switch or reopen is running). Retry shortly."), handoff: this.state.handoffs[provider] };
    return this.fast(async () => {
      const h = this.state.handoffs[provider];
      if (action === "dismiss" && this.state.notice) {
        // The notice is dismissed on its own; a finished handoff needs its own Dismiss.
        this.state.notice = null;
        await this.persist();
        return { result: ok("dismissed", "Cleared."), handoff: h };
      }
      if (!h) return { result: refuse("noHandoff", "There is no handoff for this provider."), handoff: null };
      if (action === "cancel") {
        if (h.phase === "waiting") this.update(h, { phase: "cancelled", code: "cancelled", message: cancelMessage(h) });
        else if (h.phase === "reopening") {
          const closed = h.provider === "agy" && h.affected.some((id) => !h.reopened.includes(id));
          this.update(h, {
            phase: closed ? "failed" : "cancelled",
            code: "reopenCancelled",
            message: closed ? `Reopening cancelled; ${h.affected.length - h.reopened.length} agy agents stay closed. Use Reopen agents when ready.` : "Reopening cancelled; the remaining agents keep their current session.",
          });
        } else return { result: refuse("notCancellable", "Only a waiting or reopening handoff can be cancelled."), handoff: h };
      } else if (action === "reopen") {
        const pending = h.affected.filter((id) => !h.reopened.includes(id));
        if (!["uncertain", "failed"].includes(h.phase) || pending.length === 0)
          return { result: refuse("nothingToReopen", "No closed agents are waiting to be reopened."), handoff: h };
        // Explicit owner decision after inspecting the login on the Mac.
        this.lastGoneLook.delete(h.id); // when it ends again, look right away
        this.update(h, { phase: "reopening", failedReopen: [], failedSince: undefined, deadline: this.now() + (await this.settings()).idleWaitMinutes * 60, code: "reopenRequested", message: "Reopening the closed agents as requested." });
      } else {
        if (!terminal(h)) return { result: refuse("active", "A running handoff cannot be dismissed; cancel it while it waits."), handoff: h };
        this.state.handoffs[provider] = null;
        await this.persist();
        return { result: ok("dismissed", "Cleared."), handoff: null };
      }
      await this.persist();
      return { result: ok(action, h.message), handoff: h };
    }, busy);
  }

  /** One coordination step for every provider. Without an agent API nothing is switched or reopened. */
  tick(port: AgentPort | null): Promise<void> {
    // Review L2: at most one queued tick; it uses the newest agent API offered meanwhile.
    if (port) this.tickPort = port;
    if (this.queuedTick) return this.queuedTick;
    const queued = this.serial(async () => {
      this.queuedTick = null;
      const agents = this.guard(this.tickPort ?? port);
      if (agents) this.agentApiSeen = true;
      await this.pollEvents();
      if (agents) for (const provider of handoffProviders) await this.dropGone(provider, agents);
      if (agents) for (const provider of handoffProviders) await this.retryReopen(this.state.handoffs[provider]);
      if (agents) await this.pollAgyAuto();
      for (const provider of handoffProviders) {
        const h = this.state.handoffs[provider];
        if (!h || terminal(h)) continue;
        try {
          await this.step(h, agents);
        } catch {
          if (h.phase === "switching") {
            // Only a throw after the CLI was started gets here: the result is unknown and it must not run again.
            this.update(h, { phase: "uncertain", code: "uncertain", message: "An error interrupted the handoff after the SubBaton switch was started. Check the active account and pending recovery with the SubBaton CLI on the Mac, then use Reopen agents." });
          } else {
            // An agent API failure leaves the phase as it is; the next tick retries.
            this.update(h, { code: "agentApiUnavailable", message: "Paseo's agent API did not answer; retrying." });
          }
        }
        await this.persist();
      }
    });
    this.queuedTick = queued;
    queued.catch(() => undefined).finally(() => {
      if (this.queuedTick === queued) this.queuedTick = null;
    });
    return queued;
  }
  /** Bounds every SDK call so a stale PaseoApi cannot stall the coordinator. */
  private guard(port: AgentPort | null): AgentPort | null {
    if (!port) return null;
    return {
      list: () => withTimeout(port.list(), this.listTimeoutMs),
      // Bounded where it is called: the ledger follows the request itself, past the timeout.
      reload: (id) => port.reload(id),
      isArchived: async (id) => (port.isArchived ? withTimeout(port.isArchived(id), this.listTimeoutMs) : false),
    };
  }

  /**
   * A failed or uncertain agy handoff that is the only record of agents left stopped: nothing may replace it.
   * Failed reloads stop blocking after an hour, so one broken agent does not end automatic switching for the night.
   */
  private agyStillClosed(h: Handoff | null) {
    if (!h || h.provider !== "agy" || (h.phase !== "failed" && h.phase !== "uncertain")) return false;
    if (reloadRetryable(h) && this.retriesOver(h)) return false;
    return h.affected.some((id) => !h.reopened.includes(id));
  }
  private retriesOver(h: Handoff) {
    return this.now() - (h.failedSince ?? h.updatedAt) >= REOPEN_GIVE_UP_SECONDS;
  }
  private async retryReopen(h: Handoff | null) {
    if (!h || !reloadRetryable(h) || this.retriesOver(h) || h.affected.every((id) => h.reopened.includes(id))) return;
    h.failedSince ??= h.updatedAt;
    if (this.now() - h.updatedAt < REOPEN_RETRY_SECONDS) return;
    // A fresh wait for busy agents, as for Reopen agents. Unreadable settings must not end the whole tick: keep the old one.
    const deadline = await this.settings().then((s) => this.now() + s.idleWaitMinutes * 60, () => h.deadline);
    this.lastGoneLook.delete(h.id);
    this.update(h, { phase: "reopening", failedReopen: [], deadline, code: "reopenRetry", message: "Trying again to reopen the agents that were not reopened." });
  }
  /** An agent's first failure starts the hour; its retries do not. */
  private reloadFailed(h: Handoff, id: string) {
    const agent = `${h.id}|${id}`;
    if (h.failedSince === undefined || !this.failedBefore.has(agent)) h.failedSince = this.now();
    this.failedBefore.add(agent);
    if (h.failedReopen.length === 0) this.failedFrom.set(h.id, this.now());
    h.failedReopen.push(id);
  }
  /** Unknown (also a deleted agent, or a failed read) is not archived. */
  private async archived(agents: AgentPort, id: string): Promise<boolean> {
    return (await agents.isArchived?.(id).catch(() => false)) === true;
  }
  /** An archived agent is taken off the record: there is nothing to reopen, so it neither blocks nor offers Reopen. */
  private forget(h: Handoff, ids: string[]) {
    h.affected = h.affected.filter((id) => !ids.includes(id));
    h.failedReopen = h.failedReopen.filter((id) => !ids.includes(id));
    h.gone = (h.gone ?? 0) + ids.length;
  }
  /** The same for a finished handoff that still lists agents as not reopened (also one loaded after a restart). */
  private async dropGone(provider: HandoffProvider, agents: AgentPort) {
    const h = this.state.handoffs[provider];
    if (!h || (h.phase !== "failed" && h.phase !== "uncertain")) return;
    const pending = h.affected.filter((id) => !h.reopened.includes(id));
    if (pending.length === 0 || this.now() - (this.lastGoneLook.get(h.id) ?? -Infinity) < 60) return;
    this.lastGoneLook.set(h.id, this.now());
    // All at once: one pass costs at most one timeout, so the other steps and the owner are not kept waiting.
    const archived = await Promise.all(pending.map((id) => this.archived(agents, id)));
    const gone = pending.filter((_, i) => archived[i]);
    if (gone.length === 0) return;
    this.forget(h, gone);
    this.say(`agents archived provider=${provider} count=${gone.length}, nothing to reopen for them key=${shortKey(h.switchKey ?? h.id)}`);
    if (gone.length === pending.length) {
      // Only a reopen problem is solved by this; a failed or uncertain switch stays visible as such.
      if (h.phase === "failed" && ["reopenFailed", "reopenTimeout", "reopenCancelled"].includes(h.code ?? ""))
        this.update(h, { phase: "done", code: "completed", message: `${h.stopNotHeld ? "" : "Done. "}Reopened ${agentCount(h.reopened.length)}; ${goneNote(h.gone!)}` });
      else
        this.update(h, { message: `${h.phase === "uncertain" ? "The switch result is unknown" : "The switch failed"}; check the login with the SubBaton CLI on the Mac. The closed agents are archived, so there is nothing to reopen.` });
    }
    await this.persist();
  }

  /** A reload-only Codex handoff after a verified switch; optionally restarts the shared daemon. */
  private automaticCodex(settings: HandoffSettings, code: string, message: string, switchKey: string | null = null, switchedAt: number | null = null, switchTarget: string | null = null): Handoff {
    const now = this.now();
    return {
      id: this.newId(),
      provider: "codex",
      target: null,
      targetAlias: null,
      trigger: "automaticSwitch",
      restartDaemon: settings.restartCodexDaemon,
      phase: "waiting",
      requestedAt: now,
      deadline: now + settings.idleWaitMinutes * 60,
      updatedAt: now,
      waitingFor: 0,
      code,
      message,
      affected: [],
      reopened: [],
      failedReopen: [],
      daemonOutcome: null,
      switchKey,
      switchedAt,
      switchTarget,
    };
  }
  private switchKey(key: string) {
    return key.length <= 512 ? key : "sha256:" + createHash("sha256").update(key).digest("hex");
  }
  private rememberSwitch(key: string) {
    key = this.switchKey(key);
    this.state.handledSwitches = [...this.state.handledSwitches.filter((value) => value !== key), key].slice(-200);
  }
  /** Ends an open handoff that a newer one takes over. Only claims coverage when the newer handoff will reload. */
  private supersede(old: Handoff, newerReloads: boolean) {
    const open = old.affected.filter((id) => !old.reopened.includes(id) && !old.failedReopen.includes(id)).length;
    this.stats.delete(old.id);
    this.say(`superseded provider=${old.provider} key=${shortKey(old.switchKey ?? old.id)} by a newer switch, ${open} ${open === 1 ? "agent" : "agents"} not yet reloaded${newerReloads ? ", the newer switch reloads them" : ", the newer switch does not reload (setting off)"}`);
    this.update(old, {
      phase: "done",
      code: "superseded",
      message: newerReloads
        ? "A newer switch took over; its reload covers the remaining agents."
        : `A newer switch took over; reloading after automatic switches is off, so ${open} ${open === 1 ? "agent was" : "agents were"} not reloaded.`,
    });
  }
  /** The next tick polls the event log at once (a switch was just made by the limit recheck). */
  pollEventsSoon() {
    this.lastEventPoll = -Infinity;
  }
  private async pollEvents() {
    const open = this.state.handoffs.codex;
    if (this.now() - this.lastEventPoll < 60 || (!terminal(open) && !supersedable(open) && !waitingReload(open))) return;
    const settings = await this.settings();
    if (!settings.reloadCodexAfterAutomaticSwitch && !settings.restartCodexDaemon && !settings.resumeLimitedCodexAgents) return;
    this.lastEventPoll = this.now();
    const read = await this.cli.events(this.state.eventWatermark);
    if (read.ok) {
      const startedAt = this.state.eventWatermark ?? 0;
      const fresh = read.events.filter((e) => e.at > startedAt);
      if (fresh.length > 0) {
        // Keep the first-start boundary: the bounded event log can receive late writes.
        const switches = fresh.filter((e) => e.provider === "codex" && ["automaticSwitch","switched"].includes(e.kind));
        const unseen = switches.filter((e) => !this.state.handledSwitches.includes(this.switchKey(e.transaction ? "txn:" + e.transaction : "event:" + (e.id ?? `${e.at}:${e.kind}`))));
        for (const event of switches) this.rememberSwitch(event.transaction ? "txn:" + event.transaction : "event:" + (event.id ?? `${event.at}:${event.kind}`));
        if (unseen.length > 0) {
          const old = this.state.handoffs.codex;
          if (old && !terminal(old)) this.supersede(old, settings.reloadCodexAfterAutomaticSwitch);
          this.state.handoffs.codex = this.automaticCodex(
            settings,
            "queued",
            "Codex switched. Waiting until Paseo Codex agents are idle to pick up the new login.",
            (() => {
              const last = unseen[unseen.length - 1]!;
              return this.switchKey(last.transaction ? "txn:" + last.transaction : "event:" + (last.id ?? `${last.at}:${last.kind}`));
            })(),
            unseen[unseen.length - 1]!.at,
            unseen[unseen.length - 1]!.target ?? null,
          );
        }
        await this.persist();
        if (this.state.handoffs.codex && !terminal(this.state.handoffs.codex)) return;
      }
    }
    // Without a newer switch a waiting reload is never replaced: the replacement could expire.
    if (waitingReload(this.state.handoffs.codex)) return;
    // A restart the CLI still marks as pending (for example one missed while Paseo was closed).
    // A failed attempt is not retried for 15 minutes, so a broken daemon is not restarted every minute.
    if (!settings.restartCodexDaemon || this.now() - this.lastDaemonAttempt < 900) return;
    if ((await this.cli.codexDaemonPending()) !== true) return;
    const overwritten = this.state.handoffs.codex;
    if (overwritten && !terminal(overwritten)) this.supersede(overwritten, settings.reloadCodexAfterAutomaticSwitch);
    this.state.handoffs.codex = { ...this.automaticCodex(settings, "daemonPending", "A Codex daemon restart is pending after a switch. Waiting until Paseo Codex agents are idle."), restartDaemon: true };
    await this.persist();
  }
  /**
   * Automatic agy: when running agy sessions are the only thing blocking the poller's automatic
   * switch, run it with --stop-agy limited to Paseo's own idle sessions, then reopen them.
   */
  private async pollAgyAuto() {
    if (this.now() - this.lastAgyPlan < 60 || this.now() < (this.state.agyRetryAt ?? -Infinity) || !terminal(this.state.handoffs.agy) || this.agyStillClosed(this.state.handoffs.agy)) return;
    const settings = await this.settings();
    if (!settings.closeAgyForAutomaticSwitch) return;
    this.lastAgyPlan = this.now();
    const plan = await this.cli.agyAutoPlan();
    // A renewal-only trigger has no known target yet (the final plan decides after the renewal).
    if (!plan.ok || !plan.blockedOnlyByProcesses) return;
    // After a stoppedNoSwitch, renewal-only runs wait (in memory); a plan with a real target may still switch.
    if (plan.renewalOnly && this.now() < this.agyRenewHoldUntil) {
      this.sayOnce(`hold|${Math.floor(this.agyRenewHoldUntil)}`, `agy renewal-only plan skipped, held until the 30 minute hold after the last stoppedNoSwitch ends`);
      return;
    }
    if (plan.renewalOnly) this.say(`agy renewal-only run planned (no target yet): candidate accounts need renewal, idle Paseo agy agents will be stopped and reopened`);
    const now = this.now();
    this.state.handoffs.agy = {
      id: this.newId(),
      provider: "agy",
      target: plan.target,
      targetAlias: plan.target ? (this.cli.knownAccount("agy", plan.target)?.alias ?? null) : null,
      trigger: "automaticSwitch",
      restartDaemon: false,
      phase: "waiting",
      requestedAt: now,
      deadline: now + settings.idleWaitMinutes * 60,
      updatedAt: now,
      waitingFor: 0,
      code: "queued",
      message: "An automatic agy switch is waiting only for running agy sessions. Waiting until Paseo agy agents are idle.",
      affected: [],
      reopened: [],
      failedReopen: [],
      daemonOutcome: null,
      switchKey: null,
      switchedAt: null,
      switchTarget: null,
    };
    await this.persist();
  }

  private async step(h: Handoff, agents: AgentPort | null) {
    if (h.phase === "waiting" && !reloadOnly(h) && this.now() > h.deadline) {
      this.update(h, {
        phase: "expired",
        code: "idleTimeout",
        message: expiryMessage(h),
      });
      return;
    }
    if (!agents) {
      this.update(h, { code: "agentApiUnavailable", message: "Waiting for Paseo's agent API (open a Paseo client or finish a turn)." });
      return;
    }
    if (h.phase === "waiting") await this.waitAndSwitch(h, agents);
    if (h.phase === "reopening") await this.reopen(h, agents);
  }

  private async waitAndSwitch(h: Handoff, agents: AgentPort) {
    // Checked first: a status read may take seconds, and after the final idle check below only the switch may run.
    if (h.trigger === "manual" && h.target !== null) {
      const problem = await this.cli.checkTarget(h.provider, h.target);
      if (problem?.kind === "busy") {
        this.update(h, { code: problem.code, message: problem.message });
        return;
      }
      if (problem) {
        this.update(h, { phase: "failed", code: problem.code, message: `${problem.message} No agents were closed.` });
        return;
      }
    }
    const mine = (await agents.list()).filter((a) => a.provider === paseoProviderId[h.provider]);
    // Each Paseo Codex agent has its own app-server, so a reload of one never affects another: Codex needs no
    // all-idle gate, running agents are reloaded one by one once they are idle (see reopen). Only the shared
    // daemon restart interrupts every attached session, and agy stops processes: those keep the gate.
    const perAgent = h.provider === "codex" && !h.restartDaemon;
    const busy = perAgent ? [] : mine.filter(busyStatus);
    if (busy.length > 0) {
      this.update(h, {
        waitingFor: busy.length,
        code: "turnRunning",
        message: `Waiting for ${busy.length} running ${busy.length === 1 ? "turn" : "turns"} to finish. Nothing is interrupted.`,
      });
      return;
    }
    let affected = mine.filter((a) => (perAgent ? reloadable(h.provider, a) || busyStatus(a) : reloadable(h.provider, a))).map((a) => a.id);
    if (h.target === null && h.provider === "codex") {
      const settings = await this.settings();
      if (!settings.reloadCodexAfterAutomaticSwitch) affected = [];
      let daemonOutcome = h.daemonOutcome;
      if (h.restartDaemon) {
        // Every Paseo Codex agent is idle: the idle boundary for the shared daemon.
        const pending = await this.cli.codexDaemonPending();
        // The CLI does not check for running turns, so re-check right before the restart (it interrupts them).
        const again = (await agents.list()).filter((a) => a.provider === paseoProviderId.codex);
        if (pending === true && again.some(busyStatus)) {
          this.update(h, { waitingFor: again.filter(busyStatus).length, code: "turnRunning", message: "A Codex turn started; the daemon restart waits for it." });
          return;
        }
        if (pending === true) {
          this.lastDaemonAttempt = this.now();
          daemonOutcome = await this.cli.codexDaemonRestart();
        } else daemonOutcome = pending === "busy" ? "busy" : pending === false ? "notPending" : "unknown";
        // Nothing is reloaded yet: this handoff, with its switch key, tries again until its idle wait ends.
        if (daemonOutcome === "busy") {
          this.update(h, { code: "busy", message: "Another SubBaton action is running; retrying the daemon restart." });
          return;
        }
      }
      const daemonNote =
        daemonOutcome === "restarted" ? " The shared Codex daemon was restarted." :
        daemonOutcome && !["notPending", "restarted"].includes(daemonOutcome) ? ` The Codex daemon restart did not complete (${daemonOutcome}); restart it with the SubBaton CLI when no turn runs.` : "";
      this.update(h, {
        phase: affected.length ? "reopening" : "done",
        affected,
        waitingFor: 0,
        daemonOutcome,
        deadline: this.now() + settings.idleWaitMinutes * 60,
        code: affected.length ? "reloading" : daemonOutcome === "restarted" ? "daemonRestarted" : "nothingToReload",
        message: (affected.length ? "Reloading idle Codex agents with the new login." : "No Paseo Codex agents needed a reload.") + daemonNote,
      });
      // Adoption: a verified switch. The plugin's own reload of a limited agent adopts the new login;
      // a successful daemon restart is not required (and is never enabled for this).
      const counts = countByStatus(mine);
      this.stats.set(h.id, { closed: counts.closed, byRecovery: 0 });
      this.say(`switch adopted provider=codex key=${shortKey(h.switchKey ?? h.id)} trigger=${h.trigger} agents (counted before the switch) idle=${counts.idle} error=${counts.error} running=${counts.running} closed=${counts.closed} ${closedNote(h.provider)}${affected.length === 0 ? ", no reload (setting off or none to reload)" : ""}`);
      if (h.switchKey && h.switchTarget) this.onCodexAdopted?.(h.switchKey, h.switchTarget, h.switchedAt);
      return;
    }
    const options: SwitchOptions = {};
    if (h.provider === "agy") {
      const inventory = await this.cli.agyProcesses();
      if (!inventory.ok) {
        this.update(h, { waitingFor: 1, code: "processUnknown", message: "The agy process list is unavailable; waiting rather than guessing." });
        return;
      }
      // Review H1: only processes whose ancestry runs through the Paseo daemon are Paseo's.
      // Review RH1: only the daemon itself anchors attribution, and only if the CLI names it as Paseo.
      const anchor = this.paseoAnchor;
      const seen = inventory.processes.flatMap((p) => p.ancestors ?? []).filter((a) => a.pid === anchor);
      if (inventory.processes.length > 0 && (anchor === null || seen.some((a) => !a.executable || !paseoDaemonExecutables.includes(a.executable)))) {
        this.update(h, {
          waitingFor: inventory.processes.length,
          code: "anchorUnverified",
          message: `SubBaton could not confirm which process is the Paseo daemon${seen[0]?.executable ? ` (found ${seen[0].executable.slice(0, 64)})` : ""}, so it cannot tell Paseo's agy sessions from terminal ones. Waiting; nothing is stopped.`,
        });
        return;
      }
      // Paseo's only if the anchor is an ancestor and nothing between them is a shell or terminal (RH3).
      const between = (p: AgyProcessInfo) => {
        const index = p.ancestors?.findIndex((a) => a.pid === anchor) ?? -1;
        return index < 0 ? null : p.ancestors!.slice(0, index);
      };
      const ours = (p: AgyProcessInfo) => {
        const path = between(p);
        return !!path && path.every((a) => a.executable !== null && !interactive(a.executable));
      };
      const paseo = inventory.processes.filter(ours);
      // A chain that stopped early (unreadable parent, cycle, 32-entry bound) or an unreadable name
      // between the process and the daemon proves nothing.
      const unknown = inventory.processes.filter((p) => {
        if (ours(p)) return false;
        const path = between(p);
        if (path) return !path.some((a) => a.executable !== null && interactive(a.executable));
        return p.ancestors === null || !p.complete;
      });
      const outside = inventory.processes.length - paseo.length - unknown.length;
      if (unknown.length > 0) {
        this.update(h, { waitingFor: unknown.length, code: "attributionUnknown", message: "The CLI did not report which process started each running agy session, so SubBaton cannot tell Paseo's from terminal sessions. Waiting; nothing is stopped." });
        return;
      }
      if (outside > 0) {
        this.update(h, {
          waitingFor: outside,
          code: "agyOutsidePaseo",
          message: `${outside} agy ${outside === 1 ? "session runs" : "sessions run"} outside Paseo (terminal or desktop). Finish ${outside === 1 ? "it" : "them"}; SubBaton never stops them for Paseo.`,
        });
        return;
      }
      if (paseo.length > 0 && paseo.length < affected.length) {
        // Fail closed until live tests show idle Paseo agy agents may run without a process.
        this.update(h, { waitingFor: affected.length - paseo.length, code: "attributionIncomplete", message: "Some idle Paseo agy agents have no matching agy process. Waiting rather than guessing." });
        return;
      }
      if (paseo.length > affected.length) {
        // Review RH2: an extra Paseo process (an errored or orphaned runtime) would be stopped and never
        // reopened. Fail closed until live tests show where extra processes come from.
        this.update(h, {
          waitingFor: paseo.length - affected.length,
          code: "extraPaseoProcesses",
          message: `${paseo.length} Paseo agy processes run for ${affected.length} idle Paseo agy ${affected.length === 1 ? "agent" : "agents"}. SubBaton would stop the extra ones without reopening anything, so it waits. Close agy agents in an error state or restart Paseo.`,
        });
        return;
      }
      if (paseo.length > 0) options.onlyPids = paseo.map((p) => p.pid).sort((a, b) => a - b);
      if (h.trigger === "automaticSwitch" && !options.onlyPids) {
        this.update(h, { phase: "done", affected: [], waitingFor: 0, code: "notNeeded", message: "No agy sessions are running any more; the poller switches on its own next tick. Nothing was closed." });
        return;
      }
    } else if (h.restartDaemon) options.restartDaemon = true;
    // Persist the affected set before the CLI runs so a crash can be reported precisely.
    this.update(h, { phase: "switching", affected, waitingFor: 0, code: "switching", message: h.provider === "agy" && h.trigger === "automaticSwitch" && h.target === null ? `Closing ${affected.length} idle agy ${affected.length === 1 ? "agent" : "agents"}, renewing candidate accounts (up to 10 minutes) and switching.` : h.provider === "agy" && affected.length ? `Closing ${affected.length} idle agy ${affected.length === 1 ? "agent" : "agents"} and switching.` : "Switching." });
    let again: AgentSnapshot[];
    let reopenSeconds: number;
    try {
      await this.persist();
      // Read now: once the CLI has answered, nothing that can fail may stand between its answer and the reopening.
      reopenSeconds = (await this.settings()).idleWaitMinutes * 60;
      // Review L1: re-check right before the CLI runs; anything busy or a changed idle set goes back to waiting.
      again = (await agents.list()).filter((a) => a.provider === paseoProviderId[h.provider]);
    } catch {
      // The CLI has not run, so nothing is stopped or switched and a later tick may try again.
      this.update(h, { phase: "waiting", affected: [], code: "switchNotStarted", message: "Saving the handoff or reading the settings or Paseo's agents failed before the switch. Nothing was stopped or switched; retrying." });
      return;
    }
    const idleNow = again.filter((a) => reloadable(h.provider, a)).map((a) => a.id).sort();
    if (!perAgent && (again.some(busyStatus) || idleNow.join() !== [...affected].sort().join())) {
      this.update(h, { phase: "waiting", affected: [], code: "becameBusy", message: "An agent started a turn or the set of agents changed; waiting again." });
      return;
    }
    const out =
      h.provider === "agy" && h.trigger === "automaticSwitch"
        ? await this.cli.agyAutoRunOnce(options.onlyPids ?? [])
        : await this.cli.switchAccount(h.provider, h.target!, options);
    if (h.provider === "codex" && out.kind === "switched" && out.transaction) {
      this.rememberSwitch("txn:" + out.transaction);
      // The switch is done whether or not this write works; a failed one is tried again.
      await this.persist().catch(() => undefined);
    }
    const daemonOutcome = out.daemonOutcome ?? null;
    if (out.retryAt !== undefined) this.state.agyRetryAt = out.retryAt;
    switch (out.kind) {
      case "busy":
        this.update(h, { phase: "waiting", affected: [], code: out.code, message: out.message });
        return;
      case "notAllowed":
        // An agy session outside Paseo appeared after the check; the CLI stopped and switched nothing.
        this.update(h, { phase: "waiting", affected: [], waitingFor: 1, code: "agyOutsidePaseo", message: "An agy session outside Paseo started. Nothing was stopped or switched; waiting until it ends." });
        return;
      case "notRun":
        this.update(h, { phase: "done", affected: [], code: out.code, message: `${out.message} No agents were closed.` });
        return;
      case "switched":
      case "unchanged": {
        const reload = h.provider === "agy" ? affected.length > 0 : out.kind === "switched" && affected.length > 0;
        this.update(h, {
          phase: reload ? "reopening" : "done",
          deadline: this.now() + reopenSeconds,
          daemonOutcome,
          code: out.kind === "switched" ? "switched" : "alreadyActive",
          ...(h.provider === "codex" && out.kind === "switched" && out.transaction ? { switchKey: "txn:" + out.transaction } : {}),
          message: reload ? "Switch verified. Reopening agents with their saved conversations." : out.kind === "switched" ? "Switch verified. No Paseo agents needed reopening." : "That account was already active.",
        });
        if (out.kind === "switched") {
          const counts = countByStatus(mine);
          this.stats.set(h.id, { closed: counts.closed, byRecovery: 0 });
          this.say(`switch adopted provider=${h.provider} key=${shortKey(h.switchKey ?? h.id)} trigger=${h.trigger} agents (counted before the switch) idle=${counts.idle} error=${counts.error} running=${counts.running} closed=${counts.closed} ${closedNote(h.provider)}`);
        } else this.say(`switch not needed provider=${h.provider} key=${shortKey(h.switchKey ?? h.id)}, that account was already active, ${affected.length} ${affected.length === 1 ? "agent" : "agents"} left as they are`);
        if (h.provider === "codex" && out.kind === "switched" && out.transaction)
          this.onCodexAdopted?.("txn:" + out.transaction, h.target!, this.now());
        return;
      }
      case "stoppedNoSwitch": {
        // agy renewal before a switch stopped the sessions, then the final policy chose not to switch: nothing was
        // switched, but the stopped sessions are resumed exactly as after a switch (agent.reload() reopens them).
        this.noSwitch.set(h.id, out.manualResumeRequired === true);
        this.say(`agy stoppedNoSwitch ${h.target === null ? "(renewal only) " : ""}no switch was needed, ${affected.length} idle ${affected.length === 1 ? "agent" : "agents"} stopped, manualResumeRequired=${out.manualResumeRequired === true}, renewal runs held ${AGY_RENEW_HOLD_SECONDS / 60} minutes`);
        this.agyRenewHoldUntil = this.now() + AGY_RENEW_HOLD_SECONDS;
        this.update(h, {
          phase: affected.length > 0 ? "reopening" : "done",
          deadline: this.now() + reopenSeconds,
          daemonOutcome,
          code: "stoppedNoSwitch",
          message: (affected.length > 0 ? "agy sessions were stopped to renew candidate accounts; no switch was needed. Reopening agents with their saved conversations." : "agy sessions were stopped to renew candidate accounts; no switch was needed. No Paseo agents needed reopening.") + (out.manualResumeRequired ? MANUAL_RESUME_NOTE : ""),
        });
        return;
      }
      case "stopNotHeld":
        // Owner rule: the agents are reopened by themselves, exactly as after a stoppedNoSwitch.
        if (h.trigger === "automaticSwitch" && out.retryAt === undefined) this.state.agyRetryAt = this.now() + AGY_STOP_HOLD_SECONDS;
        h.stopNotHeld = true;
        this.say(`agy stopNotHeld: agy did not stop and no login was written, ${affected.length} idle ${affected.length === 1 ? "agent is" : "agents are"} reopened`);
        this.update(h, {
          phase: affected.length > 0 ? "reopening" : "done",
          deadline: this.now() + reopenSeconds,
          daemonOutcome,
          code: "stopFailed",
          message: affected.length > 0 ? "Reopening agents with their saved conversations." : "No Paseo agents needed reopening.",
        });
        // Saved before the first reload, so a restart goes on reopening. If this write fails, a restart keeps them closed.
        await this.persist().catch(() => undefined);
        return;
      case "refused":
        // Review L4: nothing was closed, so there is nothing to reopen.
        this.update(h, { phase: "failed", affected: [], daemonOutcome, code: out.code, message: `${out.message} No agents were closed.` });
        return;
      case "stoppedFailed":
        this.update(h, {
          phase: "failed",
          daemonOutcome,
          code: out.code,
          message: `${out.message} The agy agents were stopped and stay closed. Inspect the login and recovery with the SubBaton CLI on the Mac, then use Reopen agents.`,
        });
        return;
      default:
        this.update(h, {
          phase: "uncertain",
          daemonOutcome,
          code: "uncertain",
          message: `${out.message} Affected agents stay closed until you check the login on the Mac and choose Reopen agents.`,
        });
    }
  }

  private async reopen(h: Handoff, agents: AgentPort) {
    let waiting = 0;
    const logKey = shortKey(h.switchKey ?? h.id);
    const stat = this.stats.get(h.id) ?? { closed: 0, byRecovery: 0 };
    this.stats.set(h.id, stat);
    // While others are still waited for, the failed ones are retried here; a finished handoff retries in retryReopen.
    if (h.failedReopen.length && !this.retriesOver(h) && this.now() - (this.failedFrom.get(h.id) ?? -Infinity) >= REOPEN_RETRY_SECONDS) h.failedReopen = [];
    for (const id of [...h.affected]) {
      if (h.reopened.includes(id) || h.failedReopen.includes(id)) continue;
      // Review M1: read this agent's state immediately before its reload; earlier reloads take time.
      const snap = (await agents.list()).find((a) => a.id === id);
      if (!snap) {
        if (await this.archived(agents, id)) {
          this.forget(h, [id]);
          this.say(`reload skipped agent=${shortId(id)} reason=agent archived key=${logKey}`);
        } else {
          this.reloadFailed(h, id);
          this.say(`reload failed agent=${shortId(id)} reason=agent not listed key=${logKey}`);
        }
        continue;
      }
      if (busyStatus(snap) && h.provider === "agy") {
        // Its old process was stopped by the switch, so a running agy agent already runs on the current login.
        h.reopened.push(id);
        this.say(`reload not needed agent=${shortId(id)} reason=already running again key=${logKey}`);
        continue;
      }
      if (busyStatus(snap)) {
        // reload() interrupts a running turn, so a busy agent waits for a later tick.
        waiting++;
        this.sayOnce(`queued|${h.id}|${id}`, `agent=${shortId(id)} is running, reload queued until idle key=${logKey}`);
        continue;
      }
      // One reload per Codex agent per adopted switch, shared with the limited-agent recovery.
      const key = h.provider === "codex" ? (h.switchKey ?? h.id) : null;
      if (key !== null && !this.ledger.claim(key, id)) {
        if (this.ledger.state(key, id) === "inflight") {
          waiting++; // the recovery is reloading it now; a later tick sees how that went
          continue;
        }
        h.reopened.push(id);
        // Our own reload can succeed after we stopped waiting for it.
        const own = this.failedBefore.has(`${h.id}|${id}`);
        if (!own) stat.byRecovery++;
        this.say(`reload skipped agent=${shortId(id)} reason=${own ? "the earlier reload finished after all" : "already reloaded for this switch by the limited-agent recovery"} key=${logKey}`);
        continue;
      }
      this.say(`reload started agent=${shortId(id)} status=${snap.status} key=${logKey}`);
      try {
        const request = agents.reload(id);
        if (key !== null) this.ledger.track(key, id, request);
        await withTimeout(request, this.reloadTimeoutMs);
        h.reopened.push(id);
        this.say(`reload finished agent=${shortId(id)} key=${logKey}`);
      } catch {
        this.reloadFailed(h, id);
        this.say(`reload failed agent=${shortId(id)} key=${logKey}`);
      }
    }
    const finished = (extra = "") => {
      const loaded = h.reopened.length - stat.byRecovery;
      const gone = h.gone ?? 0;
      this.say(`reopen finished provider=${h.provider} key=${logKey} reloaded=${loaded} skipped=${stat.byRecovery + gone}${stat.byRecovery ? ` (${stat.byRecovery} by the limited-agent recovery)` : ""}${gone ? ` (${gone} archived)` : ""} failed=${h.failedReopen.length} closed=${stat.closed} ${closedNote(h.provider)}${extra}`);
    };
    if (waiting > 0) {
      // Per-agent Codex reloads have no deadline: a running agent is reloaded whenever it becomes idle, for as long as
      // this switch is the current one (a newer switch supersedes it). Only the daemon-restart handoff times out
      // (a running agy agent is never waited for, see above).
      const perAgent = h.provider === "codex" && !h.restartDaemon;
      if (!perAgent && this.now() > h.deadline) {
        finished(`, ${waiting} still running after the wait, not reloaded`);
        this.stats.delete(h.id);
        // An agent that failed and is still on the old login keeps Reopen offered.
        const unreloaded = h.affected.some((id) => !h.reopened.includes(id) && this.failedBefore.has(`${h.id}|${id}`));
        this.update(h, {
          phase: unreloaded ? "failed" : "done",
          waitingFor: 0,
          code: "reopenTimeout",
          message: `Reopened ${h.reopened.length}; ${waiting} stayed busy until the wait ended and keep their current session. Reload them from Paseo when idle.`,
        });
        return;
      }
      this.update(h, { waitingFor: waiting, code: "reopenWaiting", message: `Reopened ${h.reopened.length}; ${waiting} still in a turn.` });
      return;
    }
    const failed = h.failedReopen.length;
    finished();
    this.stats.delete(h.id);
    const done = h.stopNotHeld
      ? `Reopened ${agentCount(h.reopened.length)}.`
      : this.noSwitch.has(h.id)
      ? `Done. Reopened ${agentCount(h.reopened.length)}; no switch was needed.${this.noSwitch.get(h.id) ? MANUAL_RESUME_NOTE : ""}`
      : `Done. Reopened ${agentCount(h.reopened.length)} with the new login.`;
    this.update(h, {
      phase: failed ? "failed" : "done",
      waitingFor: 0,
      code: failed ? "reopenFailed" : "completed",
      ...(failed ? { failedSince: h.failedSince ?? this.now() } : {}),
      message:
        (failed ? `Reopened ${h.reopened.length}; ${failed} could not be reopened (not listed, timed out or reload failed). Reopen them from Paseo.` : done) +
        (h.gone ? ` ${goneNote(h.gone)}` : ""),
    });
  }
}

const agentEntry = z.object({
  agent: z.object({
    id: z.string().max(256),
    provider: z.string().max(128),
    status: z.string().max(32),
    activeTurn: z.object({}).passthrough().nullable().optional(),
    archivedAt: z.string().nullable().optional(),
  }),
});
interface PaseoAgentsLike {
  agents: {
    list(options: unknown): Promise<{ entries: unknown[]; pageInfo?: { hasMore?: boolean; nextCursor?: string | null } }>;
    ref(id: string): { refresh(): Promise<{ agent?: { archivedAt?: string | null } } | null>; reload(options?: { requestId?: string }): Promise<unknown>; send(text: string): Promise<unknown> };
  };
}
/** Adapts the SDK's PaseoApi (from an RPC or hook context) to the coordinator's agent port. */
export function paseoAgentPort(api: unknown): AgentPort | null {
  const paseo = api as PaseoAgentsLike | null;
  if (!paseo?.agents || typeof paseo.agents.list !== "function" || typeof paseo.agents.ref !== "function") return null;
  return {
    async list() {
      const result: AgentSnapshot[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const response = await paseo.agents.list({ filter: { includeArchived: false, includeBackground: true }, page: { limit: 200, ...(cursor ? { cursor } : {}) } });
        for (const entry of response.entries) {
          const parsed = agentEntry.safeParse(entry);
          if (!parsed.success || parsed.data.agent.archivedAt) continue;
          const a = parsed.data.agent;
          result.push({ id: a.id, provider: a.provider, status: a.status, activeTurn: !!a.activeTurn });
        }
        if (!response.pageInfo?.hasMore) return result;
        if (!response.pageInfo.nextCursor) throw new Error("Incomplete agent list.");
        cursor = response.pageInfo.nextCursor;
      }
      throw new Error("Too many agents to list safely.");
    },
    async isArchived(id) {
      // refresh() only fetches the agent; reload() is what reopens it.
      return !!(await paseo.agents.ref(id).refresh())?.agent?.archivedAt;
    },
    async reload(id) {
      await paseo.agents.ref(id).reload({ requestId: `subbaton-handoff-${id}` });
    },
    async send(id, text) {
      await paseo.agents.ref(id).send(text);
    },
  };
}
