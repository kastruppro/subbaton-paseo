import test from "node:test";
import assert from "node:assert/strict";
import {
  HandoffCoordinator,
  paseoAgentPort,
  paseoAnchorPid,
  type AgentSnapshot,
  type AgyProcessInfo,
  type HandoffCli,
  type SwitchOptions,
  type SwitchOutcome,
} from "../server/handoff.js";
import { LimitedAgentRecovery } from "../server/limited-agents.js";
import { scripted, ok as okReply } from "./settings-fixtures.js";
import type { HandoffSettings, HandoffState } from "../shared/handoff.js";

const target = "22222222-2222-4222-8222-222222222222";
const agent = (id: string, provider: string, status = "idle", activeTurn = false): AgentSnapshot => ({ id, provider, status, activeTurn });

class FakeAgents {
  agents: AgentSnapshot[] = [];
  reloads: string[] = [];
  failReload = new Set<string>();
  archived = new Set<string>();
  async isArchived(id: string) {
    return this.archived.has(id);
  }
  async list() {
    return this.agents.map((a) => ({ ...a }));
  }
  async reload(id: string) {
    if (this.failReload.has(id)) throw new Error("reload failed");
    this.reloads.push(id);
  }
}
// The process tree used in these tests: 500 is the Paseo daemon ("Paseo Helper"), whose parent 400
// is a login shell; 900 is a terminal shell; 700 a shell the daemon started.
const paseoPid = 500;
const names: Record<number, string> = { 500: "Paseo Helper", 400: "zsh", 900: "zsh", 700: "sh", 600: "node", 1: "launchd" };
const proc = (pid: number, ancestors: number[] | null = [paseoPid, 400, 1], kind = "cli", complete = ancestors !== null): AgyProcessInfo => ({
  pid,
  kind,
  ancestors: ancestors?.map((a) => ({ pid: a, executable: names[a] ?? null })) ?? null,
  complete,
});
class FakeCli implements HandoffCli {
  switches: { provider: string; target: string; options: SwitchOptions }[] = [];
  processes: AgyProcessInfo[] | null = [];
  outcome: SwitchOutcome = { kind: "switched", code: "switched", message: "Switched.", daemonOutcome: "not-requested" };
  events_: { id?: string; transaction?: string; target?: string; at: number; provider: string; kind: string }[] = [];
  eventReads: (number | null)[] = [];
  gate: Promise<void> | null = null;
  plan: { ok: true; blockedOnlyByProcesses: boolean; target: string | null; renewalOnly?: boolean } | { ok: false } = { ok: true, blockedOnlyByProcesses: false, target: null };
  planReads = 0;
  autoRuns: number[][] = [];
  autoOutcome: SwitchOutcome = { kind: "switched", code: "switched", message: "Automatic switch verified." };
  daemonPending: boolean | "busy" | null = false;
  daemonRestarts = 0;
  daemonOutcome = "restarted";
  pendingReads = 0;
  async agyAutoPlan() {
    this.planReads++;
    return this.plan;
  }
  async agyAutoRunOnce(pids: number[]) {
    this.autoRuns.push(pids);
    return this.autoOutcome;
  }
  async codexDaemonPending() {
    this.pendingReads++;
    return this.daemonPending;
  }
  async codexDaemonRestart() {
    this.daemonRestarts++;
    if (this.daemonOutcome === "restarted") this.daemonPending = false;
    return this.daemonOutcome;
  }
  async agyProcesses() {
    return this.processes ? { ok: true as const, processes: this.processes } : { ok: false as const };
  }
  async switchAccount(provider: "codex" | "agy", t: string, options: SwitchOptions) {
    this.switches.push({ provider, target: t, options });
    if (this.gate) await this.gate;
    return this.outcome;
  }
  async events(since: number | null) {
    this.eventReads.push(since);
    return { ok: true as const, events: this.events_ };
  }
  knownAccount(_p: string, t: string) {
    return t === target ? { alias: "home" } : null;
  }
  async checkTarget(): Promise<SwitchOutcome | null> {
    return null;
  }
}
class MemoryStore {
  saved: HandoffState | null = null;
  setAsideCalls = 0;
  constructor(public initial: unknown = null, public failLoad = false) {}
  async load() {
    if (this.failLoad) throw new Error("unreadable");
    return this.initial;
  }
  async setAside() {
    this.setAsideCalls++;
    return "handoff-v1.json.unreadable-1";
  }
  async save(state: HandoffState) {
    this.saved = structuredClone(state);
  }
}
const setup = (settings: Partial<HandoffSettings> = {}, initial: unknown = null, failLoad = false, options = {}) => {
  const cli = new FakeCli();
  const agents = new FakeAgents();
  const store = new MemoryStore(initial, failLoad);
  const logs: string[] = [];
  let now = 1000;
  const faults = { settings: false };
  const coordinator = new HandoffCoordinator(
    cli,
    store,
    async () => faults.settings ? Promise.reject(new Error("settings unreadable")) : ({ reloadCodexAfterAutomaticSwitch: true, restartCodexDaemon: false, closeAgyForAutomaticSwitch: true, idleWaitMinutes: 30, resumeLimitedCodexAgents: true, ...settings }),
    () => now,
    (() => {
      let n = 0;
      return () => `h${++n}`;
    })(),
    { paseoAnchor: paseoPid, log: (line: string) => void logs.push(line), ...options },
  );
  return { cli, agents, store, coordinator, logs, faults, advance: (s: number) => (now += s) };
};

test("agy: waits for idle, stops only via the CLI, switches, then reloads only the affected agy agents", async () => {
  const { cli, agents, coordinator } = setup();
  agents.agents = [agent("a1", "antigravity"), agent("a2", "antigravity", "running", true), agent("c1", "codex"), agent("k1", "claude", "running", true)];
  cli.processes = [proc(12), proc(11, [600, paseoPid, 400, 1])];
  assert.equal((await coordinator.request("agy", target)).result.outcome, "success");
  await coordinator.tick(agents);
  assert.equal(coordinator.status().handoffs.agy?.phase, "waiting");
  assert.equal(coordinator.status().handoffs.agy?.waitingFor, 1);
  assert.equal(cli.switches.length, 0);
  assert.deepEqual(agents.reloads, []);
  agents.agents[1] = agent("a2", "antigravity");
  await coordinator.tick(agents);
  assert.deepEqual(cli.switches, [{ provider: "agy", target, options: { onlyPids: [11, 12] } }]);
  assert.deepEqual(agents.reloads, ["a1", "a2"]);
  const h = coordinator.status().handoffs.agy!;
  assert.equal(h.phase, "done");
  assert.deepEqual(h.affected, ["a1", "a2"]);
});

test("agy automatic: stoppedNoSwitch reopens the stopped agents like a switch, without a failure", async () => {
  const { cli, agents, coordinator, advance } = setup();
  agents.agents = [agent("a1", "antigravity")];
  cli.processes = [proc(11)];
  cli.plan = { ok: true, blockedOnlyByProcesses: true, target };
  cli.autoOutcome = { kind: "stoppedNoSwitch", code: "stoppedNoSwitch", message: "ok" };
  advance(61);
  await coordinator.tick(agents);
  assert.deepEqual(cli.autoRuns, [[11]]);
  assert.deepEqual(agents.reloads, ["a1"], "the stopped session is reopened with its saved conversation");
  const h = coordinator.status().handoffs.agy!;
  assert.equal(h.phase, "done");
  assert.equal(h.code, "completed");
  assert.match(h.message, /no switch/i);
  assert.deepEqual(h.affected, ["a1"]);
});

test("agy automatic: a stop whose replan failed says that no switch was made, and reopens the agents", async () => {
  // The CLI's answer when another command held the lock after the stop: a switch can still be needed.
  const cliAnswer = scripted();
  cliAnswer.cli.on(["agy", "auto", "run-once"], okReply({ outcome: "stoppedNoSwitch", reason: "replanFailed", stoppedProcesses: [{ pid: 11 }], resumeCommands: [], manualResumeRequired: false }));
  const { cli, agents, coordinator, advance } = setup();
  agents.agents = [agent("a1", "antigravity")];
  cli.processes = [proc(11)];
  cli.plan = { ok: true, blockedOnlyByProcesses: true, target };
  cli.autoOutcome = await cliAnswer.service.agyAutoRunOnce([11]);
  assert.equal(cli.autoOutcome.message, "agy sessions were stopped to renew candidate accounts; no switch was made.");
  advance(61);
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads, ["a1"]);
  assert.equal(coordinator.status().handoffs.agy!.message, "Done. Reopened 1 agent; no switch was made.");
});

test("N-M2: an automatic agy handoff starts for renewal alone (no known target) and reopens the stopped agents", async () => {
  const { cli, agents, coordinator, advance } = setup();
  agents.agents = [agent("a1", "antigravity")];
  cli.processes = [proc(11)];
  cli.plan = { ok: true, blockedOnlyByProcesses: true, target: null };
  cli.autoOutcome = { kind: "stoppedNoSwitch", code: "stoppedNoSwitch", message: "ok", manualResumeRequired: true };
  advance(61);
  await coordinator.tick(agents);
  assert.deepEqual(cli.autoRuns, [[11]]);
  assert.deepEqual(agents.reloads, ["a1"]);
  const h = coordinator.status().handoffs.agy!;
  assert.equal(h.target, null);
  assert.equal(h.phase, "done");
  assert.match(h.message, /no switch/i);
  assert.match(h.message, /no saved conversation/i, "N-L1: the owner sees why a thread may start fresh");
});
test("N2-M1: after a stoppedNoSwitch, renewal-only runs are held for 30 minutes; a plan with a real target is not", async () => {
  const { cli, agents, coordinator, advance } = setup();
  agents.agents = [agent("a1", "antigravity")];
  cli.processes = [proc(11)];
  cli.plan = { ok: true, blockedOnlyByProcesses: true, target: null, renewalOnly: true };
  cli.autoOutcome = { kind: "stoppedNoSwitch", code: "stoppedNoSwitch", message: "ok" };
  advance(61);
  await coordinator.tick(agents);
  assert.equal(cli.autoRuns.length, 1);
  advance(61);
  await coordinator.tick(agents);
  assert.equal(cli.autoRuns.length, 1, "a second renewal-only plan within 30 minutes stops nothing");
  cli.plan = { ok: true, blockedOnlyByProcesses: true, target, renewalOnly: false };
  advance(61);
  await coordinator.tick(agents);
  assert.equal(cli.autoRuns.length, 2, "a real target may still switch during the hold");
  cli.plan = { ok: true, blockedOnlyByProcesses: true, target: null, renewalOnly: true };
  advance(61);
  await coordinator.tick(agents);
  assert.equal(cli.autoRuns.length, 2, "still inside the hold");
  advance(1800);
  await coordinator.tick(agents);
  assert.equal(cli.autoRuns.length, 3, "after 30 minutes renewal may run again");
});
test("agy: only processes descended from the Paseo daemon count; anything else waits (fail closed)", async () => {
  const cases: [AgentSnapshot[], AgyProcessInfo[] | null, string][] = [
    [[agent("a1", "antigravity")], [proc(11), proc(12, [900, 1])], "agyOutsidePaseo"],
    [[agent("a1", "antigravity")], [proc(11, [900, 1], "desktop")], "agyOutsidePaseo"],
    [[agent("a1", "antigravity")], null, "processUnknown"],
    [[agent("a1", "antigravity")], [proc(11, null)], "attributionUnknown"],
    // Review H1: two idle agents, one Paseo process and one terminal session must not be stopped.
    [[agent("a1", "antigravity"), agent("a2", "antigravity")], [proc(11), proc(12, [900, 1])], "agyOutsidePaseo"],
    [[agent("a1", "antigravity"), agent("a2", "antigravity")], [proc(11)], "attributionIncomplete"],
  ];
  for (const [list, processes, code] of cases) {
    const { cli, agents, coordinator } = setup();
    agents.agents = list;
    cli.processes = processes;
    await coordinator.request("agy", target);
    await coordinator.tick(agents);
    const h = coordinator.status().handoffs.agy!;
    assert.equal(h.phase, "waiting", code);
    assert.equal(h.code, code);
    assert.equal(cli.switches.length, 0);
  }
});

test("agy without running processes switches without --stop-agy", async () => {
  const { cli, agents, coordinator } = setup();
  cli.processes = [];
  await coordinator.request("agy", target);
  await coordinator.tick(agents);
  assert.deepEqual(cli.switches[0]?.options, {});
  assert.equal(coordinator.status().handoffs.agy?.phase, "done");
});

test("uncertain, refused and stopped-but-failed switches never reopen; an explicit reopen does", async () => {
  for (const kind of ["uncertain", "refused", "stoppedFailed"] as const) {
    const { cli, agents, coordinator } = setup();
    agents.agents = [agent("a1", "antigravity")];
    cli.processes = [proc(11)];
    cli.outcome = { kind, code: kind === "refused" ? "needsLogin" : kind, message: "CLI said no." };
    await coordinator.request("agy", target);
    await coordinator.tick(agents);
    const h = coordinator.status().handoffs.agy!;
    assert.equal(h.phase, kind === "uncertain" ? "uncertain" : "failed", kind);
    assert.deepEqual(agents.reloads, []);
    if (kind === "refused") {
      assert.match(h.message, /No agents were closed/);
      assert.deepEqual(h.affected, []);
      assert.equal((await coordinator.control("agy", "reopen")).result.code, "nothingToReopen");
      continue;
    }
    assert.match(h.message, /Reopen agents/);
    assert.equal((await coordinator.control("agy", "reopen")).result.outcome, "success");
    await coordinator.tick(agents);
    assert.deepEqual(agents.reloads, ["a1"]);
    assert.equal(coordinator.status().handoffs.agy?.phase, "done");
  }
});

test("codex: reloads idle Codex agents after a verified switch; daemon restart only when enabled", async () => {
  for (const restart of [false, true]) {
    const { cli, agents, coordinator } = setup({ restartCodexDaemon: restart });
    agents.agents = [agent("c1", "codex"), agent("c2", "codex", "closed"), agent("a1", "antigravity")];
    cli.outcome = { kind: "switched", code: "switched", message: "ok", daemonOutcome: restart ? "restarted" : "not-requested" };
    await coordinator.request("codex", target);
    await coordinator.tick(agents);
    assert.deepEqual(cli.switches[0]?.options, restart ? { restartDaemon: true } : {});
    assert.deepEqual(agents.reloads, ["c1"]);
    assert.equal(coordinator.status().handoffs.codex?.daemonOutcome, restart ? "restarted" : "not-requested");
  }
});

test("codex: a running Codex turn defers both the switch and any daemon restart", async () => {
  const { cli, agents, coordinator } = setup({ restartCodexDaemon: true });
  agents.agents = [agent("c1", "codex", "running", true)];
  await coordinator.request("codex", target);
  await coordinator.tick(agents);
  assert.equal(cli.switches.length, 0);
  assert.equal(coordinator.status().handoffs.codex?.code, "turnRunning");
});

test("an agent that starts a turn before its reopen is reloaded only once it is idle again", async () => {
  const { cli, agents, coordinator } = setup();
  agents.agents = [agent("c1", "codex"), agent("c2", "codex")];
  const original = cli.switchAccount.bind(cli);
  cli.switchAccount = async (provider, t, flags) => {
    agents.agents[1] = agent("c2", "codex", "running", true);
    return original(provider, t, flags);
  };
  await coordinator.request("codex", target);
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads, ["c1"]);
  assert.equal(coordinator.status().handoffs.codex?.phase, "reopening");
  agents.agents[1] = agent("c2", "codex");
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads, ["c1", "c2"]);
  assert.equal(coordinator.status().handoffs.codex?.phase, "done");
});

test("reload failures and vanished agents are reported, not retried forever", async () => {
  const { agents, coordinator } = setup();
  agents.agents = [agent("c1", "codex"), agent("c2", "codex")];
  agents.failReload.add("c1");
  await coordinator.request("codex", target);
  const reload = agents.reload.bind(agents);
  agents.reload = async (id) => {
    agents.agents = agents.agents.filter((a) => a.id !== "c2");
    return reload(id);
  };
  await coordinator.tick(agents);
  const h = coordinator.status().handoffs.codex!;
  assert.equal(h.phase, "failed");
  assert.deepEqual(h.failedReopen.sort(), ["c1", "c2"]);
  assert.deepEqual(h.affected, ["c1", "c2"], "not listed is no proof: the agent stays on the record");
});

test("single flight: one handoff per provider and concurrent ticks never switch twice", async () => {
  const { cli, agents, coordinator } = setup();
  await coordinator.request("codex", target);
  assert.equal((await coordinator.request("codex", target)).result.code, "busy");
  assert.equal((await coordinator.request("agy", "33333333-3333-4333-8333-333333333333")).result.code, "unknownAccount");
  agents.agents = [agent("c1", "codex")];
  let release!: () => void;
  cli.gate = new Promise((r) => (release = r));
  const first = coordinator.tick(agents);
  const second = coordinator.tick(agents);
  await new Promise((r) => setTimeout(r, 5));
  release();
  await Promise.all([first, second]);
  assert.equal(cli.switches.length, 1);
  assert.deepEqual(agents.reloads, ["c1"]);
});

test("waiting expires after the idle window without changing anything; cancel works only while waiting or reopening", async () => {
  const { cli, agents, coordinator, advance } = setup({ idleWaitMinutes: 1 });
  agents.agents = [agent("a1", "antigravity", "running", true)];
  await coordinator.request("agy", target);
  advance(61);
  await coordinator.tick(agents);
  assert.equal(coordinator.status().handoffs.agy?.phase, "expired");
  assert.equal(cli.switches.length, 0);
  await coordinator.control("agy", "dismiss");
  await coordinator.request("agy", target);
  assert.equal((await coordinator.control("agy", "cancel")).result.outcome, "success");
  assert.equal(coordinator.status().handoffs.agy?.phase, "cancelled");
  assert.equal((await coordinator.control("agy", "cancel")).result.code, "notCancellable");
});

test("without Paseo's agent API nothing is switched or reopened", async () => {
  const { cli, coordinator } = setup();
  await coordinator.request("codex", target);
  await coordinator.tick(null);
  assert.equal(cli.switches.length, 0);
  assert.equal(coordinator.status().handoffs.codex?.code, "agentApiUnavailable");
});

const persisted = (phase: string, extra: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  eventWatermark: 500,
  handoffs: {
    codex: null,
    agy: {
      id: "old",
      provider: "agy",
      target,
      targetAlias: "home",
      trigger: "manual",
      restartDaemon: false,
      phase,
      requestedAt: 900,
      deadline: 99999,
      updatedAt: 950,
      waitingFor: 0,
      code: null,
      message: "x",
      affected: ["a1", "a2"],
      reopened: [],
      failedReopen: [],
      daemonOutcome: null,
      ...extra,
    },
  },
});

test("a retry that is due with unreadable settings does not stop the other handoff", async () => {
  const saved = persisted("reopening");
  const failed = { ...saved.handoffs.agy, id: "c", provider: "codex", phase: "failed", code: "reopenFailed", affected: ["c1"], updatedAt: 750 };
  const { agents, coordinator, advance, faults } = setup({}, { ...saved, handoffs: { ...saved.handoffs, codex: failed } });
  agents.agents = [agent("a1", "antigravity"), agent("a2", "antigravity"), agent("c1", "codex")];
  await coordinator.tick(null); // polls the events, so the next minute reads no settings there
  advance(51);
  faults.settings = true;
  await coordinator.tick(agents);
  assert.equal(coordinator.status().handoffs.codex?.phase, "done");
  assert.equal(coordinator.status().handoffs.agy?.phase, "done");
  assert.deepEqual(agents.reloads, ["c1", "a1", "a2"]);
});

test("crash during the CLI switch resumes as uncertain and keeps agents closed", async () => {
  const { cli, agents, coordinator, store } = setup({}, persisted("switching"));
  agents.agents = [agent("a1", "antigravity"), agent("a2", "antigravity")];
  await coordinator.tick(agents);
  const h = coordinator.status().handoffs.agy!;
  assert.equal(h.phase, "uncertain");
  assert.equal(h.code, "interrupted");
  assert.equal(cli.switches.length, 0);
  assert.deepEqual(agents.reloads, []);
  assert.equal(store.saved?.handoffs.agy?.phase, "uncertain");
});

test("crash during reopening continues with the agents not yet reopened", async () => {
  const { cli, agents, coordinator } = setup({}, persisted("reopening", { reopened: ["a1"] }));
  agents.agents = [agent("a1", "antigravity"), agent("a2", "antigravity", "closed")];
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads, ["a2"]);
  assert.equal(cli.switches.length, 0);
  assert.equal(coordinator.status().handoffs.agy?.phase, "done");
});

test("corrupt persisted state is replaced, never interpreted", async () => {
  const { cli, agents, coordinator } = setup({}, { schemaVersion: 9, handoffs: { agy: { phase: "switching" } } });
  await coordinator.tick(agents);
  assert.equal(coordinator.status().handoffs.agy, null);
  assert.equal(cli.switches.length, 0);
});

test("a Codex automatic switch event queues a reload-only handoff; older events are ignored", async () => {
  const { cli, agents, coordinator, advance } = setup();
  cli.events_ = [{ at: 900, provider: "codex", kind: "automaticSwitch" }];
  agents.agents = [agent("c1", "codex"), agent("a1", "antigravity")];
  await coordinator.tick(agents);
  assert.equal(coordinator.status().handoffs.codex, null);
  assert.deepEqual(cli.eventReads, [1000]);
  advance(61);
  cli.events_ = [{ at: 1050, provider: "agy", kind: "paused" }, { at: 1055, provider: "codex", kind: "automaticSwitch" }];
  await coordinator.tick(agents);
  const h = coordinator.status().handoffs.codex!;
  assert.equal(h.trigger, "automaticSwitch");
  assert.equal(h.target, null);
  assert.equal(cli.switches.length, 0);
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads, ["c1"]);
  assert.equal(coordinator.status().handoffs.codex?.phase, "done");
});

test("the automatic reload follow-up can be turned off", async () => {
  const { cli, agents, coordinator } = setup({ reloadCodexAfterAutomaticSwitch: false, resumeLimitedCodexAgents: false });
  cli.events_ = [{ at: 2000, provider: "codex", kind: "automaticSwitch" }];
  await coordinator.tick(agents);
  assert.deepEqual(cli.eventReads, []);
});

test("the Paseo adapter lists non-archived agents and reopens with reload(), never refresh()", async () => {
  const calls: string[] = [];
  const api = {
    agents: {
      async list(options: { page?: { cursor?: string } }) {
        calls.push(`list:${options.page?.cursor ?? ""}`);
        return options.page?.cursor
          ? { entries: [{ agent: { id: "a2", provider: "antigravity", status: "running", activeTurn: { turnId: "t" } } }], pageInfo: { hasMore: false, nextCursor: null } }
          : { entries: [{ agent: { id: "a1", provider: "antigravity", status: "idle", activeTurn: null } }, { agent: { id: "x", provider: "codex", status: "idle", archivedAt: "2026-01-01" } }, { bogus: true }], pageInfo: { hasMore: true, nextCursor: "c2" } };
      },
      ref(id: string) {
        return {
          async reload() {
            calls.push(`reload:${id}`);
          },
          async refresh() {
            throw new Error("refresh must not be used to reopen");
          },
        };
      },
    },
  };
  const port = paseoAgentPort(api)!;
  assert.deepEqual(await port.list(), [
    { id: "a1", provider: "antigravity", status: "idle", activeTurn: false },
    { id: "a2", provider: "antigravity", status: "running", activeTurn: true },
  ]);
  await port.reload("a1");
  assert.deepEqual(calls, ["list:", "list:c2", "reload:a1"]);
  assert.equal(paseoAgentPort(null), null);
  assert.equal(paseoAgentPort({}), null);
});

test("L1: an agent that turns busy after the process check sends the handoff back to waiting", async () => {
  const { cli, agents, coordinator } = setup();
  agents.agents = [agent("a1", "antigravity")];
  cli.processes = [proc(11)];
  const original = agents.list.bind(agents);
  let calls = 0;
  agents.list = async () => (++calls === 2 ? [agent("a1", "antigravity", "running", true)] : original());
  await coordinator.request("agy", target);
  await coordinator.tick(agents);
  assert.equal(cli.switches.length, 0);
  const h = coordinator.status().handoffs.agy!;
  assert.equal(h.phase, "waiting");
  assert.equal(h.code, "becameBusy");
  await coordinator.tick(agents);
  assert.equal(cli.switches.length, 1);
});

test("M1: each agent is re-read right before its reload; one that turned busy meanwhile waits", async () => {
  const { agents, coordinator } = setup();
  agents.agents = [agent("c1", "codex"), agent("c2", "codex")];
  const reload = agents.reload.bind(agents);
  agents.reload = async (id) => {
    await reload(id);
    if (id === "c1") agents.agents[1] = agent("c2", "codex", "running", true);
  };
  await coordinator.request("codex", target);
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads, ["c1"]);
  assert.equal(coordinator.status().handoffs.codex?.code, "reopenWaiting");
  agents.agents[1] = agent("c2", "codex");
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads, ["c1", "c2"]);
});

test("L2: ticks coalesce, stuck SDK calls time out and owner actions answer busy quickly", async () => {
  const { agents, coordinator } = setup({}, null, false, { listTimeoutMs: 30, fastWaitMs: 10 });
  await coordinator.request("codex", target);
  let lists = 0;
  agents.list = () => {
    lists++;
    return new Promise(() => {});
  };
  const ticks = Array.from({ length: 5 }, () => coordinator.tick(agents));
  const answer = await coordinator.control("codex", "cancel");
  assert.equal(answer.result.code, "busy");
  await Promise.all(ticks);
  assert.ok(lists <= 2, `lists ${lists}`);
  assert.equal(coordinator.status().handoffs.codex?.code, "agentApiUnavailable");
  assert.equal(coordinator.status().handoffs.codex?.phase, "waiting");
});

test("L3: an unreadable state file is set aside and reported once", async () => {
  const { agents, coordinator, store } = setup({}, null, true);
  await coordinator.tick(agents);
  assert.equal(store.setAsideCalls, 1);
  assert.match(coordinator.status().notice?.message ?? "", /may have been interrupted/);
  await coordinator.request("codex", target);
  await coordinator.control("codex", "cancel");
  await coordinator.control("codex", "dismiss");
  assert.equal(coordinator.status().notice, null);
  assert.equal(coordinator.status().handoffs.codex?.phase, "cancelled", "the notice is dismissed on its own");
  const future = setup({}, { schemaVersion: 2, handoffs: {} });
  await future.coordinator.tick(future.agents);
  assert.equal(future.store.setAsideCalls, 1);
  assert.equal(future.coordinator.status().notice?.code, "stateUnreadable");
});

test("L5: reopening can be cancelled and closed agy agents stay reopenable", async () => {
  const { coordinator } = setup({}, persisted("reopening"));
  assert.equal((await coordinator.control("agy", "cancel")).result.outcome, "success");
  assert.equal(coordinator.status().handoffs.agy?.code, "reopenCancelled");
  assert.equal(coordinator.status().handoffs.agy?.phase, "failed");
  assert.equal((await coordinator.control("agy", "reopen")).result.outcome, "success");
});
test("L5: reopening after a daemon restart still has a deadline", async () => {
  const saved = persisted("reopening", { provider: "codex", target: null, restartDaemon: true, affected: ["c1"], deadline: 999 });
  const { agents, coordinator } = setup({}, { ...saved, handoffs: { codex: saved.handoffs.agy, agy: null } });
  agents.agents = [agent("c1", "codex", "running", true)];
  await coordinator.tick(agents);
  assert.equal(coordinator.status().handoffs.codex?.code, "reopenTimeout");
  assert.equal(coordinator.status().handoffs.codex?.phase, "done");
});

test("agy: an incomplete ancestor chain without the Paseo PID is unattributable; a refused allowlist waits", async () => {
  const { cli, agents, coordinator } = setup();
  agents.agents = [agent("a1", "antigravity")];
  cli.processes = [proc(11), proc(12, [900], "cli", false)];
  await coordinator.request("agy", target);
  await coordinator.tick(agents);
  assert.equal(coordinator.status().handoffs.agy?.code, "attributionUnknown");
  agents.agents = [agent("a1", "antigravity"), agent("a2", "antigravity")];
  cli.processes = [proc(11), proc(12, [600, paseoPid, 1], "cli", false)];
  cli.outcome = { kind: "notAllowed", code: "processesNotAllowed", message: "x" };
  await coordinator.tick(agents);
  assert.deepEqual(cli.switches.at(-1)?.options, { onlyPids: [11, 12] });
  const h = coordinator.status().handoffs.agy!;
  assert.equal(h.phase, "waiting");
  assert.equal(h.code, "agyOutsidePaseo");
  assert.deepEqual(h.affected, []);
});

test("automatic agy: runs auto run-once with Paseo's PIDs only when processes are the only blocker", async () => {
  const { cli, agents, coordinator, advance } = setup();
  agents.agents = [agent("a1", "antigravity")];
  cli.processes = [proc(11)];
  await coordinator.tick(agents);
  assert.equal(cli.autoRuns.length, 0);
  assert.equal(coordinator.status().handoffs.agy, null);
  cli.plan = { ok: true, blockedOnlyByProcesses: true, target };
  advance(61);
  await coordinator.tick(agents);
  assert.deepEqual(cli.autoRuns, [[11]]);
  assert.equal(cli.switches.length, 0);
  const h = coordinator.status().handoffs.agy!;
  assert.equal(h.trigger, "automaticSwitch");
  assert.equal(h.targetAlias, "home");
  assert.equal(h.phase, "done");
  assert.deepEqual(agents.reloads, ["a1"]);
});

test("automatic agy: off by setting, terminal sessions wait, refusals close nothing, a failed stop honours retryAt", async () => {
  const off = setup({ closeAgyForAutomaticSwitch: false });
  off.cli.plan = { ok: true, blockedOnlyByProcesses: true, target };
  await off.coordinator.tick(off.agents);
  assert.equal(off.cli.planReads, 0);

  const { cli, agents, coordinator, advance } = setup();
  agents.agents = [agent("a1", "antigravity")];
  cli.plan = { ok: true, blockedOnlyByProcesses: true, target };
  cli.processes = [proc(11), proc(12, [900, 1])];
  await coordinator.tick(agents);
  assert.equal(coordinator.status().handoffs.agy?.code, "agyOutsidePaseo");
  assert.equal(cli.autoRuns.length, 0);
  await coordinator.control("agy", "cancel");

  cli.processes = [proc(11)];
  cli.autoOutcome = { kind: "notRun", code: "processStopRefused", message: "The automatic switch did not run. Nothing was stopped." };
  advance(61);
  await coordinator.tick(agents);
  let h = coordinator.status().handoffs.agy!;
  assert.equal(h.phase, "done");
  assert.deepEqual(h.affected, []);
  assert.equal((await coordinator.control("agy", "reopen")).result.code, "nothingToReopen");

  cli.autoOutcome = { kind: "stoppedFailed", code: "stopFailed", message: "Some agy sessions did not stop.", retryAt: 1000 + 122 + 900 };
  advance(61);
  await coordinator.tick(agents);
  h = coordinator.status().handoffs.agy!;
  assert.equal(h.phase, "failed");
  assert.deepEqual(h.affected, ["a1"]);
  await coordinator.control("agy", "dismiss");
  const reads = cli.planReads;
  advance(120);
  await coordinator.tick(agents);
  assert.equal(cli.planReads, reads, "no plan read before retryAt");
  advance(900);
  await coordinator.tick(agents);
  assert.equal(cli.planReads, reads + 1);
});

test("Codex daemon: restarted at the idle boundary after an automatic switch, never while a turn runs", async () => {
  const { cli, agents, coordinator, advance } = setup({ restartCodexDaemon: true });
  agents.agents = [agent("c1", "codex", "running", true)];
  cli.daemonPending = true;
  cli.events_ = [{ at: 2000, provider: "codex", kind: "automaticSwitch" }];
  await coordinator.tick(agents);
  assert.equal(coordinator.status().handoffs.codex?.restartDaemon, true);
  assert.equal(cli.daemonRestarts, 0);
  agents.agents = [agent("c1", "codex")];
  // A turn starts between the idle check and the restart: no restart.
  const list = agents.list.bind(agents);
  let calls = 0;
  agents.list = async () => (++calls === 2 ? [agent("c1", "codex", "running", true)] : list());
  await coordinator.tick(agents);
  assert.equal(cli.daemonRestarts, 0);
  assert.equal(coordinator.status().handoffs.codex?.code, "turnRunning");
  agents.list = list;
  await coordinator.tick(agents);
  assert.equal(cli.daemonRestarts, 1);
  const h = coordinator.status().handoffs.codex!;
  assert.equal(h.daemonOutcome, "restarted");
  assert.deepEqual(agents.reloads, ["c1"]);
  assert.equal(h.phase, "done");
  advance(61);
  await coordinator.tick(agents);
  assert.equal(cli.daemonRestarts, 1, "cleared flag: no second restart");
});

test("Codex daemon: a pending flag without an event is picked up; a failed restart is not retried for 15 minutes", async () => {
  const { cli, agents, coordinator, advance } = setup({ restartCodexDaemon: true, reloadCodexAfterAutomaticSwitch: false });
  agents.agents = [agent("c1", "codex")];
  cli.daemonPending = true;
  cli.daemonOutcome = "failed";
  await coordinator.tick(agents);
  assert.equal(cli.daemonRestarts, 1);
  const h = coordinator.status().handoffs.codex!;
  assert.equal(h.daemonOutcome, "failed");
  assert.deepEqual(agents.reloads, []);
  assert.match(h.message, /did not complete/);
  advance(61);
  await coordinator.tick(agents);
  assert.equal(cli.daemonRestarts, 1);
  advance(900);
  await coordinator.tick(agents);
  assert.equal(cli.daemonRestarts, 2);
  const quiet = setup();
  quiet.cli.daemonPending = true;
  await quiet.coordinator.tick(quiet.agents);
  assert.equal(quiet.cli.pendingReads, 0, "setting off: never read or restarted");
});

test("RH1: a terminal agy that shares the daemon's parent is outside Paseo; nothing is stopped", async () => {
  const { cli, agents, coordinator } = setup();
  agents.agents = [agent("a1", "antigravity")];
  // The owner started the daemon from shell 400 and also runs agy from that shell.
  cli.processes = [proc(11), proc(12, [400, 1])];
  await coordinator.request("agy", target);
  await coordinator.tick(agents);
  const h = coordinator.status().handoffs.agy!;
  assert.equal(h.phase, "waiting");
  assert.equal(h.code, "agyOutsidePaseo");
  assert.equal(cli.switches.length, 0);
});

test("RH1: an anchor that is not the Paseo daemon (shell, tmux, terminal, launchd, unknown) is never trusted", async () => {
  for (const executable of ["zsh", "tmux", "Terminal", "iTerm2", "launchd", "login", "node", null]) {
    const { cli, agents, coordinator } = setup({}, null, false, { paseoAnchor: 400 });
    agents.agents = [agent("a1", "antigravity")];
    cli.processes = [{ pid: 11, kind: "cli", ancestors: [{ pid: 400, executable }, { pid: 1, executable: "launchd" }], complete: true }];
    await coordinator.request("agy", target);
    await coordinator.tick(agents);
    const h = coordinator.status().handoffs.agy!;
    assert.equal(h.phase, "waiting", String(executable));
    assert.equal(h.code, "anchorUnverified");
    assert.equal(cli.switches.length, 0);
  }
  const none = setup({}, null, false, { paseoAnchor: null });
  none.agents.agents = [agent("a1", "antigravity")];
  none.cli.processes = [proc(11)];
  await none.coordinator.request("agy", target);
  await none.coordinator.tick(none.agents);
  assert.equal(none.coordinator.status().handoffs.agy?.code, "anchorUnverified");
});

test("RH1: the anchor is the forking daemon (ppid) for a forked plugin, the process itself otherwise", () => {
  assert.equal(paseoAnchorPid({ pid: 50, ppid: 40, forked: true }), 40);
  assert.equal(paseoAnchorPid({ pid: 50, ppid: 40, forked: false }), 50);
  assert.equal(paseoAnchorPid({ pid: 50, ppid: 1, forked: true }), null, "reparented to launchd: the daemon is gone");
});

test("RH2: more Paseo agy processes than idle Paseo agy agents waits", async () => {
  const { cli, agents, coordinator } = setup();
  agents.agents = [agent("a1", "antigravity")];
  cli.processes = [proc(11), proc(12)];
  await coordinator.request("agy", target);
  await coordinator.tick(agents);
  const h = coordinator.status().handoffs.agy!;
  assert.equal(h.phase, "waiting");
  assert.equal(h.code, "extraPaseoProcesses");
  assert.match(h.message, /2 Paseo agy processes/);
  assert.equal(cli.switches.length, 0);
});

test("RH3: agy started in a Paseo terminal pane (a shell between it and the daemon) is never Paseo's", async () => {
  for (const shell of ["zsh", "-zsh", "bash", "sh", "fish", "tmux", "login", "screen", "zellij", "Terminal", "iTerm2", "ghostty"]) {
    const { cli, agents, coordinator } = setup();
    // One idle Paseo agent without a live process; the terminal session would fill its slot by count.
    agents.agents = [agent("a1", "antigravity")];
    cli.processes = [{ pid: 12, kind: "cli", ancestors: [{ pid: 700, executable: shell }, { pid: paseoPid, executable: "Paseo Helper" }, { pid: 1, executable: "launchd" }], complete: true }];
    await coordinator.request("agy", target);
    await coordinator.tick(agents);
    const h = coordinator.status().handoffs.agy!;
    assert.equal(h.phase, "waiting", shell);
    assert.equal(h.code, "agyOutsidePaseo", shell);
    assert.equal(cli.switches.length, 0);
  }
  // An unreadable name between the process and the daemon proves nothing either.
  const { cli, agents, coordinator } = setup();
  agents.agents = [agent("a1", "antigravity")];
  cli.processes = [{ pid: 12, kind: "cli", ancestors: [{ pid: 700, executable: null }, { pid: paseoPid, executable: "Paseo Helper" }, { pid: 1, executable: "launchd" }], complete: true }];
  await coordinator.request("agy", target);
  await coordinator.tick(agents);
  assert.equal(coordinator.status().handoffs.agy?.code, "attributionUnknown");
  assert.equal(cli.switches.length, 0);
});


test("manual Codex switch events reload only after idle and are not replayed", async () => {
  const { cli, agents, coordinator, advance } = setup();
  agents.agents = [agent("c1","codex","running",true)];
  cli.events_ = [{id:"manual-1",transaction:"txn-1",at:1050,provider:"codex",kind:"switched"}];
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads,[]);
  agents.agents = [agent("c1","codex")];
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads,["c1"]);
  advance(61); await coordinator.tick(agents);
  assert.deepEqual(agents.reloads,["c1"]);
  assert.equal(cli.switches.length,0);
});

test("plugin-owned switch transaction is not reloaded twice by its event", async () => {
  const {cli,agents,coordinator,advance,store} = setup();
  agents.agents = [agent("c1","codex")];
  cli.outcome = {kind:"switched",code:"switched",message:"verified",transaction:"own-txn"};
  await coordinator.request("codex",target);
  await coordinator.tick(agents);
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads,["c1"]);
  assert.ok(store.saved?.handledSwitches.includes("txn:own-txn"));
  cli.events_ = [{id:"own-event",transaction:"own-txn",at:1055,provider:"codex",kind:"switched"}];
  advance(61); await coordinator.tick(agents);
  assert.deepEqual(agents.reloads,["c1"]);
});


test("manual switch replay and older events are ignored after persisted dedupe", async () => {
  const initial = {schemaVersion:1,handoffs:{codex:null,agy:null},eventWatermark:1000,handledSwitches:["txn:handled"],notice:null};
  const {cli,agents,coordinator} = setup({},initial);
  agents.agents = [agent("c1","codex")];
  cli.events_ = [{id:"old",transaction:"old",at:900,provider:"codex",kind:"switched"},{id:"repeat",transaction:"handled",at:1050,provider:"codex",kind:"switched"}];
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads,[]);
});

test("late and same-time switch events are handled by identity rather than newest timestamp", async () => {
  const {cli,agents,coordinator,advance} = setup();
  agents.agents = [agent("c1","codex")];
  cli.events_ = [{id:"newer",at:1100,provider:"codex",kind:"switched"}];
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads,["c1"]);
  advance(61);
  cli.events_.push({id:"late",at:1050,provider:"codex",kind:"switched"},{id:"same-time",at:1100,provider:"codex",kind:"switched"});
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads,["c1","c1"]);
  advance(61); await coordinator.tick(agents);
  assert.deepEqual(agents.reloads,["c1","c1"]);
  assert.ok(cli.eventReads.every((since) => since === 1000));
});

test("maximum event identifiers never invalidate the persisted dedupe state", async () => {
  const {handoffStateSchema} = await import("../shared/handoff.js");
  for (const field of ["transaction","id"] as const) {
    const {cli,agents,coordinator,store,advance} = setup();
    agents.agents = [agent("c1","codex")];
    cli.events_ = [{id:"event",at:1050,provider:"codex",kind:"switched",[field]:"x".repeat(512)}];
    await coordinator.tick(agents);
    assert.equal(handoffStateSchema.safeParse(store.saved).success,true);
    assert.ok(store.saved!.handledSwitches.every((key) => key.length <= 512));
    advance(61); await coordinator.tick(agents);
    assert.deepEqual(agents.reloads,["c1"]);
    const restarted = setup({},store.saved);
    restarted.agents.agents = [agent("c1","codex")];
    restarted.cli.events_ = cli.events_;
    await restarted.coordinator.tick(restarted.agents);
    assert.equal(restarted.store.setAsideCalls,0);
    assert.deepEqual(restarted.agents.reloads,[]);
  }
});

// 0.9.0: limited-agent continuation may start after a verified Codex switch (the plugin's own reload
// of the agent adopts the new login; a successful daemon restart is not required).
test("adoption is reported for every verified manual Codex switch, whatever the daemon restart did", async () => {
  for (const [kind, daemonOutcome, expectAdopted] of [
    ["switched", "restarted", true],
    ["switched", "pending", true],
    ["switched", "failed", true],
    ["switched", "busy", true],
    ["switched", "not-requested", true],
    ["unchanged", "restarted", false],
  ] as const) {
    const { cli, agents, coordinator } = setup({ restartCodexDaemon: true });
    const adopted: [string, string | null][] = [];
    coordinator.onCodexAdopted = (key, account) => void adopted.push([key, account]);
    agents.agents = [agent("c1", "codex")];
    cli.outcome = { kind, code: kind, message: "ok", daemonOutcome, transaction: "T1" };
    await coordinator.request("codex", target);
    await coordinator.tick(agents);
    assert.deepEqual(adopted, expectAdopted ? [["txn:T1", target]] : [], `${kind}/${daemonOutcome}`);
  }
});
test("manual switch with the daemon restart opt-in off is still adopted", async () => {
  const { cli, agents, coordinator } = setup({ restartCodexDaemon: false });
  const adopted: string[] = [];
  coordinator.onCodexAdopted = (key) => void adopted.push(key);
  agents.agents = [agent("c1", "codex")];
  cli.outcome = { kind: "switched", code: "switched", message: "ok", daemonOutcome: "not-requested", transaction: "T2" };
  await coordinator.request("codex", target);
  await coordinator.tick(agents);
  assert.deepEqual(adopted, ["txn:T2"]);
  assert.equal(cli.daemonRestarts, 0, "continuation never enables the restart");
});
test("a manual switch without a transaction identity is never adopted", async () => {
  const { cli, agents, coordinator } = setup({ restartCodexDaemon: true });
  const adopted: string[] = [];
  coordinator.onCodexAdopted = (key) => void adopted.push(key);
  agents.agents = [agent("c1", "codex")];
  cli.outcome = { kind: "switched", code: "switched", message: "ok", daemonOutcome: "restarted" };
  await coordinator.request("codex", target);
  await coordinator.tick(agents);
  assert.deepEqual(adopted, []);
});
test("an automatic switch is adopted at the idle boundary, keyed by its switch event and time", async () => {
  for (const [restartCodexDaemon, outcome, expected] of [
    [true, "restarted", ["txn:T9"]],
    [true, "failed", ["txn:T9"]],
    [true, "busy", []],
    [false, "restarted", ["txn:T9"]],
  ] as const) {
    const { cli, agents, coordinator } = setup({ restartCodexDaemon });
    const adopted: [string, number | null][] = [];
    coordinator.onCodexAdopted = (key, _account, switchedAt) => void adopted.push([key, switchedAt]);
    agents.agents = [agent("c1", "codex")];
    cli.daemonPending = true;
    cli.daemonOutcome = outcome;
    cli.events_ = [{ id: "e1", transaction: "T9", target, at: 2000, provider: "codex", kind: "automaticSwitch" }];
    await coordinator.tick(agents);
    await coordinator.tick(agents);
    assert.deepEqual(adopted, expected.map((k) => [k, 2000]), `${restartCodexDaemon}/${outcome}`);
  }
});
test("automatic switch events are watched for continuation even when reload and restart are both off", async () => {
  const { cli, agents, coordinator } = setup({ restartCodexDaemon: false, reloadCodexAfterAutomaticSwitch: false });
  const adopted: string[] = [];
  coordinator.onCodexAdopted = (key) => void adopted.push(key);
  agents.agents = [agent("c1", "codex")];
  cli.events_ = [{ id: "e1", transaction: "T9", target, at: 2000, provider: "codex", kind: "automaticSwitch" }];
  await coordinator.tick(agents);
  await coordinator.tick(agents);
  assert.deepEqual(adopted, ["txn:T9"]);
  assert.deepEqual(agents.reloads, [], "the handoff itself reloads nothing");
});
test("with continuation off, switch events are not watched when reload and restart are off", async () => {
  const { cli, agents, coordinator } = setup({ restartCodexDaemon: false, reloadCodexAfterAutomaticSwitch: false, resumeLimitedCodexAgents: false });
  cli.events_ = [{ id: "e1", transaction: "T9", target, at: 2000, provider: "codex", kind: "automaticSwitch" }];
  await coordinator.tick(agents);
  assert.deepEqual(cli.eventReads, []);
});
test("a daemon restart that is merely pending from an unknown switch is not adopted", async () => {
  const { cli, agents, coordinator } = setup({ restartCodexDaemon: true });
  const adopted: string[] = [];
  coordinator.onCodexAdopted = (key) => void adopted.push(key);
  agents.agents = [agent("c1", "codex")];
  cli.daemonPending = true;
  await coordinator.tick(agents);
  await coordinator.tick(agents);
  assert.equal(cli.daemonRestarts, 1);
  assert.deepEqual(adopted, []);
});

test("P9-2: the automatic switch event's target is carried to adoption; an unknown target is not adopted", async () => {
  const B = "66666666-6666-4666-8666-666666666666";
  for (const [eventTarget, expected] of [[B, [["txn:T9", B]]], [undefined, []]] as const) {
    const { cli, agents, coordinator } = setup({ restartCodexDaemon: false });
    const adopted: [string, string | null][] = [];
    coordinator.onCodexAdopted = (key, account) => void adopted.push([key, account]);
    agents.agents = [agent("c1", "codex")];
    cli.events_ = [{ id: "e1", transaction: "T9", at: 2000, provider: "codex", kind: "automaticSwitch", ...(eventTarget ? { target: eventTarget } : {}) }];
    await coordinator.tick(agents);
    await coordinator.tick(agents);
    assert.deepEqual(adopted, expected as never, String(eventTarget));
  }
});

// Per-agent Codex reloads: no all-idle gate; only the shared daemon restart keeps it.
test("codex: one busy and two idle agents reload the idle ones at once and the busy one when it turns idle", async () => {
  const { cli, agents, coordinator } = setup();
  agents.agents = [agent("c1", "codex"), agent("c2", "codex", "error"), agent("c3", "codex", "running", true)];
  await coordinator.request("codex", target);
  await coordinator.tick(agents);
  assert.equal(cli.switches.length, 1, "the switch does not wait for the running agent");
  assert.deepEqual(agents.reloads.sort(), ["c1", "c2"]);
  assert.equal(coordinator.status().handoffs.codex?.phase, "reopening");
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads.sort(), ["c1", "c2"], "a running turn is never interrupted");
  agents.agents[2] = agent("c3", "codex");
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads.sort(), ["c1", "c2", "c3"]);
  assert.equal(coordinator.status().handoffs.codex?.phase, "done");
});
test("codex: a busy agent has no deadline; it is reloaded whenever it turns idle and never blocks the others", async () => {
  const { agents, coordinator, advance } = setup({ idleWaitMinutes: 1 });
  agents.agents = [agent("c1", "codex"), agent("c3", "codex", "running", true)];
  await coordinator.request("codex", target);
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads, ["c1"]);
  advance(3 * 3600);
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads, ["c1"]);
  assert.equal(coordinator.status().handoffs.codex?.phase, "reopening", "still waiting for the running turn");
  agents.agents[1] = agent("c3", "codex");
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads, ["c1", "c3"]);
  assert.equal(coordinator.status().handoffs.codex?.phase, "done");
});
test("R3-M2: a new switch event supersedes a reopening Codex handoff and reloads every agent under its own key", async () => {
  const { cli, agents, coordinator, advance } = setup();
  cli.events_ = [];
  agents.agents = [agent("c1", "codex"), agent("c3", "codex", "running", true)];
  await coordinator.request("codex", target);
  await coordinator.tick(agents);
  const first = coordinator.status().handoffs.codex!;
  assert.equal(first.phase, "reopening");
  advance(61);
  cli.events_ = [{ at: 1060, provider: "codex", kind: "automaticSwitch", target }];
  await coordinator.tick(agents);
  const second = coordinator.status().handoffs.codex!;
  assert.notEqual(second.id, first.id);
  assert.equal(second.trigger, "automaticSwitch");
  assert.deepEqual(agents.reloads, ["c1", "c1"], "the idle agent is reloaded once per switch");
  agents.agents[1] = agent("c3", "codex");
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads.filter((id) => id === "c3"), ["c3"], "the late agent is reloaded once, under the newest switch");
});
test("R3-M2: a manual request is accepted while a Codex handoff only waits to reload running agents", async () => {
  const { agents, coordinator } = setup();
  agents.agents = [agent("c1", "codex", "running", true)];
  await coordinator.request("codex", target);
  await coordinator.tick(agents);
  assert.equal(coordinator.status().handoffs.codex?.phase, "reopening");
  const again = await coordinator.request("codex", target);
  assert.equal(again.result.outcome, "success");
});
test("codex: the shared daemon restart still waits for every agent to be idle", async () => {
  const { cli, agents, coordinator } = setup({ restartCodexDaemon: true });
  agents.agents = [agent("c1", "codex"), agent("c3", "codex", "running", true)];
  await coordinator.request("codex", target);
  await coordinator.tick(agents);
  assert.equal(cli.switches.length, 0);
  assert.deepEqual(agents.reloads, []);
  agents.agents[1] = agent("c3", "codex");
  await coordinator.tick(agents);
  assert.equal(cli.switches.length, 1);
  assert.deepEqual(agents.reloads.sort(), ["c1", "c3"]);
});

test("R4-L1: an automatic supersede with the reload setting off does not claim the old pending reloads are covered", async () => {
  const settings: Partial<HandoffSettings> = {};
  const { cli, agents, coordinator, advance } = setup(settings);
  agents.agents = [agent("c1", "codex"), agent("c3", "codex", "running", true)];
  await coordinator.request("codex", target);
  await coordinator.tick(agents);
  const first = coordinator.status().handoffs.codex!;
  assert.equal(first.phase, "reopening");
  settings.reloadCodexAfterAutomaticSwitch = false;
  advance(61);
  cli.events_ = [{ at: 1060, provider: "codex", kind: "automaticSwitch", target }];
  await coordinator.tick(agents);
  assert.equal(first.code, "superseded");
  assert.match(first.message, /not reloaded/);
  assert.doesNotMatch(first.message, /covers the remaining/);
  assert.deepEqual(agents.reloads, ["c1"], "nothing reloads the running agent");
});
test("R4-L3: the daemon-pending fallback marks an overwritten reopening handoff as superseded", async () => {
  const settings: Partial<HandoffSettings> = {};
  const { cli, agents, coordinator, advance } = setup(settings);
  agents.agents = [agent("c1", "codex"), agent("c3", "codex", "running", true)];
  await coordinator.request("codex", target);
  await coordinator.tick(agents);
  const first = coordinator.status().handoffs.codex!;
  assert.equal(first.phase, "reopening");
  settings.restartCodexDaemon = true;
  cli.daemonPending = true;
  advance(61);
  cli.events_ = [];
  await coordinator.tick(agents);
  assert.equal(first.code, "superseded");
  assert.equal(first.phase, "done");
  assert.equal(coordinator.status().handoffs.codex?.code === "daemonPending" || coordinator.status().handoffs.codex?.restartDaemon === true, true);
});

// 0.9.7: the handoff logs every decision to the plugin log (prefix, short agent ids and the switch key only).
const hasLine = (logs: string[], re: RegExp) => logs.some((l) => re.test(l));
const assertLogSafe = (logs: string[]) => {
  for (const line of logs) {
    assert.ok(line.startsWith("[subbaton] handoff: "), line);
    assert.ok(!/\n/.test(line), "one line per decision");
    assert.ok(!/[\w.+-]+@[\w-]+\.[\w.-]+/.test(line), `no e-mail addresses: ${line}`);
    assert.ok(!/(sk-[A-Za-z0-9]|Bearer|eyJ[A-Za-z0-9]|refresh|access_?token|auth\.json|password|secret)/i.test(line), `no secrets: ${line}`);
  }
};
test("log: a Codex switch logs the adoption with counts, each reload, the queued busy agent and the finish", async () => {
  const { cli, agents, coordinator, logs } = setup();
  cli.outcome = { kind: "switched", code: "switched", message: "ok", daemonOutcome: "not-requested", transaction: "T7" };
  agents.agents = [agent("c1aaaaaaaa", "codex"), agent("c2bbbbbbbb", "codex", "error"), agent("c3cccccccc", "codex", "running", true), agent("c4dddddddd", "codex", "closed")];
  await coordinator.request("codex", target);
  await coordinator.tick(agents);
  await coordinator.tick(agents);
  assert.ok(hasLine(logs, /switch adopted provider=codex key=txn:T7 trigger=manual agents \(counted before the switch\) idle=1 error=1 running=1 closed=1 \(closed: not loaded, starts on the new login when opened\)/), logs.join("\n"));
  assert.ok(hasLine(logs, /reload started agent=c1aaaaaa status=idle key=txn:T7/));
  assert.ok(hasLine(logs, /reload finished agent=c1aaaaaa/));
  assert.ok(hasLine(logs, /reload started agent=c2bbbbbb status=error/));
  assert.equal(logs.filter((l) => /agent=c3cccccc is running, reload queued until idle/.test(l)).length, 1, "queued once, not on every tick");
  assert.ok(!hasLine(logs, /agent=c4dddddd/), "a closed agent is not an agent decision");
  assert.ok(!hasLine(logs, /reopen finished/), "not finished while an agent still runs");
  agents.agents[2] = agent("c3cccccccc", "codex");
  await coordinator.tick(agents);
  assert.ok(hasLine(logs, /reload finished agent=c3cccccc/));
  assert.ok(hasLine(logs, /reopen finished provider=codex key=txn:T7 reloaded=3 skipped=0 failed=0 closed=1 \(closed: not loaded, starts on the new login when opened\)/), logs.join("\n"));
  assertLogSafe(logs);
});
test("log: a failed reload, a vanished agent and a reload done by the recovery are logged with the reason", async () => {
  const { cli, agents, coordinator, logs } = setup();
  cli.outcome = { kind: "switched", code: "switched", message: "ok", daemonOutcome: "not-requested", transaction: "T8" };
  agents.agents = [agent("f1aaaaaaaa", "codex"), agent("f2bbbbbbbb", "codex")];
  agents.failReload.add("f1aaaaaaaa");
  coordinator.ledger.claim("txn:T8", "f2bbbbbbbb"); // the limited-agent recovery got there first
  coordinator.ledger.finish("txn:T8", "f2bbbbbbbb", true);
  await coordinator.request("codex", target);
  await coordinator.tick(agents);
  assert.ok(hasLine(logs, /reload failed agent=f1aaaaaa key=txn:T8/));
  assert.ok(hasLine(logs, /reload skipped agent=f2bbbbbb reason=already reloaded for this switch by the limited-agent recovery/));
  assert.ok(hasLine(logs, /reopen finished provider=codex key=txn:T8 reloaded=0 skipped=1 \(1 by the limited-agent recovery\) failed=1/), logs.join("\n"));
  assertLogSafe(logs);
});
// A failed reload does not count as the one reload of this switch, and a running one is not yet one.
const twoCodex = () => {
  const ctx = setup();
  ctx.agents.agents = [agent("c1", "codex"), agent("c2", "codex")];
  return ctx;
};
test("Reopen agents reloads an agent whose reload failed, instead of counting it as reopened", async () => {
  const { agents, coordinator } = twoCodex();
  agents.failReload.add("c1");
  await coordinator.request("codex", target);
  await coordinator.tick(agents);
  assert.equal(coordinator.status().handoffs.codex?.code, "reopenFailed");
  agents.failReload.clear();
  await coordinator.control("codex", "reopen");
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads, ["c2", "c1"]);
  assert.equal(coordinator.status().handoffs.codex?.phase, "done");
});
test("an agent whose reload by the recovery failed is reloaded by the handoff", async () => {
  const { agents, coordinator } = twoCodex();
  coordinator.ledger.claim("h1", "c1");
  coordinator.ledger.finish("h1", "c1", false);
  await coordinator.request("codex", target);
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads, ["c1", "c2"]);
  assert.equal(coordinator.status().handoffs.codex?.phase, "done");
});
test("an agent the recovery is still reloading is waited for, not counted as reopened", async () => {
  const { agents, coordinator } = twoCodex();
  coordinator.ledger.claim("h1", "c1");
  await coordinator.request("codex", target);
  await coordinator.tick(agents);
  assert.equal(coordinator.status().handoffs.codex?.phase, "reopening");
  assert.deepEqual(coordinator.status().handoffs.codex?.reopened, ["c2"]);
  coordinator.ledger.finish("h1", "c1", true);
  await coordinator.tick(agents);
  assert.equal(coordinator.status().handoffs.codex?.phase, "done");
  assert.deepEqual(coordinator.status().handoffs.codex?.reopened, ["c2", "c1"]);
  assert.deepEqual(agents.reloads, ["c2"], "never a second reload after one that worked");
});
// The same retry as agy: every 5 minutes, for one hour after the first failure.
const codexFailed = async (settings: Partial<HandoffSettings> = {}) => {
  const ctx = setup(settings);
  ctx.agents.agents = [agent("c1", "codex"), agent("c2", "codex")];
  ctx.agents.failReload.add("c1");
  await ctx.coordinator.request("codex", target);
  const run = async (seconds: number) => {
    ctx.advance(seconds);
    await ctx.coordinator.tick(ctx.agents);
    return ctx.coordinator.status().handoffs.codex!;
  };
  assert.equal((await run(0)).code, "reopenFailed");
  const tries = () => ctx.logs.filter((l) => /reload started agent=c1/.test(l)).length;
  return { ...ctx, run, tries };
};
test("codex: a failed reload is tried again after 5 minutes; a reloaded agent is not reloaded again", async () => {
  const { agents, run } = await codexFailed();
  assert.equal((await run(299)).phase, "failed", "not before 5 minutes");
  agents.failReload.clear();
  assert.equal((await run(1)).phase, "done");
  assert.deepEqual(agents.reloads, ["c2", "c1"]);
});
test("codex: a retry never interrupts a running agent, and Cancel ends it", async () => {
  const { agents, coordinator, run } = await codexFailed();
  agents.agents[0] = agent("c1", "codex", "running", true);
  assert.equal((await run(300)).phase, "reopening");
  assert.deepEqual(agents.reloads, ["c2"]);
  await coordinator.control("codex", "cancel");
  agents.agents[0] = agent("c1", "codex");
  assert.equal((await run(300)).phase, "cancelled");
  assert.deepEqual(agents.reloads, ["c2"]);
});
test("codex: after an hour of failed reloads it stays failed, and Reopen is still offered", async () => {
  const { agents, coordinator, run, tries } = await codexFailed();
  for (let i = 0; i < 20; i++) await run(300);
  assert.equal(tries(), 12);
  assert.equal(coordinator.status().handoffs.codex?.code, "reopenFailed");
  agents.failReload.clear();
  assert.equal((await coordinator.control("codex", "reopen")).result.outcome, "success");
  assert.equal((await run(0)).phase, "done");
});
test("codex: Dismiss ends the retries", async () => {
  const { coordinator, agents, advance, tries } = await codexFailed();
  await coordinator.control("codex", "dismiss");
  advance(300);
  await coordinator.tick(agents);
  assert.equal(coordinator.status().handoffs.codex, null);
  assert.equal(tries(), 1);
});
test("codex: a newer switch supersedes a handoff that still has a reload to retry", async () => {
  const { cli, agents, run } = await codexFailed();
  agents.failReload.clear();
  cli.events_ = [{ at: 1300, provider: "codex", kind: "automaticSwitch", target }];
  const h = await run(300);
  assert.equal(h.trigger, "automaticSwitch");
  assert.deepEqual(agents.reloads, ["c2", "c1", "c2"], "every agent once for the new switch, no retry on top");
});
test("codex daemon restart: a late retry waits for a busy agent instead of giving up on the old deadline", async () => {
  const { agents, run } = await codexFailed({ restartCodexDaemon: true, idleWaitMinutes: 5 });
  agents.agents[0] = agent("c1", "codex", "running", true);
  assert.equal((await run(600)).phase, "reopening");
});
// A failed reload is retried on time also while another agent is still in a long turn.
const codexOneLongTurn = async () => {
  const ctx = setup();
  ctx.agents.agents = [agent("c1", "codex"), agent("c2", "codex", "running", true)];
  ctx.agents.failReload.add("c1");
  await ctx.coordinator.request("codex", target);
  const run = async (seconds: number) => {
    ctx.advance(seconds);
    await ctx.coordinator.tick(ctx.agents);
    return ctx.coordinator.status().handoffs.codex!;
  };
  await run(0);
  const tries = () => ctx.logs.filter((l) => /reload started agent=c1/.test(l)).length;
  return { ...ctx, run, tries };
};
test("codex: a failed reload is retried for one hour while another agent is still in a turn", async () => {
  const { agents, run, tries } = await codexOneLongTurn();
  await run(299);
  assert.equal(tries(), 1, "not before 5 minutes");
  await run(1);
  assert.equal(tries(), 2);
  for (let i = 0; i < 20; i++) await run(300);
  assert.equal(tries(), 12, "one hour after the first failure");
  agents.agents[1] = agent("c2", "codex");
  assert.equal((await run(5)).code, "reopenFailed");
  assert.deepEqual(agents.reloads, ["c2"], "an agent that never failed is waited for without a deadline");
});
test("codex: an agent that first fails after another's hour still gets its own retries", async () => {
  const { agents, run } = await codexOneLongTurn();
  for (let i = 0; i < 20; i++) await run(300);
  agents.failReload.add("c2");
  agents.agents[1] = agent("c2", "codex");
  assert.equal((await run(5)).code, "reopenFailed");
  agents.failReload.clear();
  assert.equal((await run(300)).phase, "done");
});
test("codex daemon restart: a failed agent left at the idle deadline ends as failed, with Reopen offered", async () => {
  const { agents, coordinator, advance } = setup({ restartCodexDaemon: true, idleWaitMinutes: 1 });
  agents.agents = [agent("c1", "codex"), agent("c2", "codex")];
  const reload = agents.reload.bind(agents);
  agents.reload = async (id) => {
    if (id !== "c1") return reload(id);
    agents.agents[1] = agent("c2", "codex", "running", true); // a turn starts while c1's reload fails
    throw new Error("reload failed");
  };
  await coordinator.request("codex", target);
  await coordinator.tick(agents);
  advance(61);
  await coordinator.tick(agents);
  assert.equal(coordinator.status().handoffs.codex?.phase, "failed");
  assert.equal((await coordinator.control("codex", "reopen")).result.outcome, "success");
});
test("codex daemon: a busy pending check keeps the switch's own handoff, so agents are reloaded once", async () => {
  const { cli, agents, coordinator, advance } = setup({ restartCodexDaemon: true });
  agents.agents = [agent("c1", "codex"), agent("c2", "codex")];
  cli.daemonPending = "busy";
  await coordinator.init();
  cli.events_ = [{ at: 1001, provider: "codex", kind: "automaticSwitch", target }];
  advance(61);
  await coordinator.tick(agents);
  assert.equal(coordinator.status().handoffs.codex?.phase, "waiting");
  assert.deepEqual(agents.reloads, []);
  cli.daemonPending = true;
  await coordinator.tick(agents);
  advance(61);
  await coordinator.tick(agents);
  assert.equal(cli.daemonRestarts, 1);
  assert.deepEqual(agents.reloads, ["c1", "c2"]);
});
test("codex daemon: a pending check that stays busy ends at the handoff's idle wait", async () => {
  const { cli, agents, coordinator, advance } = setup({ restartCodexDaemon: true });
  agents.agents = [agent("c1", "codex")];
  cli.daemonPending = "busy";
  await coordinator.init();
  cli.events_ = [{ at: 1001, provider: "codex", kind: "automaticSwitch", target }];
  advance(61);
  await coordinator.tick(agents);
  advance(1801);
  await coordinator.tick(agents);
  assert.equal(coordinator.status().handoffs.codex?.phase, "expired");
});
// A local timeout ends the waiting, not the request: the claim follows what really happens to it.
const slowReloads = (t: { after(fn: () => void): void }) => {
  const alive = setInterval(() => {}, 1000); // the timeouts under test do not keep the process running
  t.after(() => clearInterval(alive));
  const ctx = setup({}, null, false, { reloadTimeoutMs: 20 });
  ctx.agents.agents = [agent("c1", "codex")];
  const sent: { succeed(): void; fail(): void }[] = [];
  ctx.agents.reload = () => new Promise<void>((resolve, reject) => void sent.push({ succeed: resolve, fail: () => reject(new Error("late")) }));
  const tick = async () => {
    await ctx.coordinator.tick(ctx.agents);
    return ctx.coordinator.status().handoffs.codex!;
  };
  return { ...ctx, sent, tick };
};
/** The recovery sends the reload, gives up waiting, and only then does the handoff meet the agent. */
const recoveryTimedOut = async (t: { after(fn: () => void): void }) => {
  let clock = 1000; // the limit ends before the switch is adopted
  const ctx = slowReloads(t);
  const recovery = new LimitedAgentRecovery({ load: async () => null, save: async () => {} }, async () => true, async () => "acct", () => clock++, 20, () => {}, undefined, ctx.coordinator.ledger);
  const limited = { id: "c1", provider: "codex" };
  await recovery.turnBefore(limited, "t1");
  await recovery.turnAfter(limited, "t1", { kind: "failed", error: { message: "You've hit your usage limit." } });
  await recovery.adopt("h1", "acct");
  await recovery.run({ list: () => ctx.agents.list(), reload: (id) => ctx.agents.reload(id), send: async () => {} });
  assert.equal(ctx.sent.length, 1);
  await ctx.coordinator.request("codex", target);
  assert.equal((await ctx.tick()).phase, "reopening", "still open: waited for, not sent again");
  assert.equal(ctx.sent.length, 1);
  return ctx;
};
test("a timed-out recovery reload that succeeds later is not sent again", async (t) => {
  const { sent, tick } = await recoveryTimedOut(t);
  sent[0]!.succeed();
  assert.equal((await tick()).phase, "done");
  assert.equal(sent.length, 1);
});
test("a timed-out recovery reload that fails later is sent again", async (t) => {
  const { sent, tick } = await recoveryTimedOut(t);
  sent[0]!.fail();
  await tick();
  assert.equal(sent.length, 2);
});
test("a reload that never settles can be claimed again after 5 minutes", async (t) => {
  const { sent, tick, advance } = await recoveryTimedOut(t);
  advance(299);
  await tick();
  assert.equal(sent.length, 1);
  advance(1);
  await tick();
  assert.equal(sent.length, 2);
});
test("codex: the handoff's own timed-out reload is not sent again while it is open", async (t) => {
  const { coordinator, sent, tick } = slowReloads(t);
  await coordinator.request("codex", target);
  assert.equal((await tick()).code, "reopenFailed");
  await coordinator.control("codex", "reopen");
  assert.equal((await tick()).phase, "reopening");
  assert.equal(sent.length, 1);
  sent[0]!.succeed();
  assert.equal((await tick()).phase, "done");
  assert.equal(sent.length, 1);
});
test("log: a superseded reopening handoff is logged", async () => {
  const { cli, agents, coordinator, advance, logs } = setup();
  cli.events_ = [];
  agents.agents = [agent("s1aaaaaaaa", "codex", "running", true)];
  await coordinator.request("codex", target);
  await coordinator.tick(agents);
  advance(61);
  cli.events_ = [{ at: 1060, provider: "codex", kind: "automaticSwitch", target }];
  await coordinator.tick(agents);
  assert.ok(hasLine(logs, /superseded provider=codex key=\S+ by a newer switch, 1 agent not yet reloaded, the newer switch reloads them/), logs.join("\n"));
  assertLogSafe(logs);
});
test("log: the agy renewal-only path, stoppedNoSwitch and the hold are logged", async () => {
  const { cli, agents, coordinator, advance, logs } = setup();
  agents.agents = [agent("g1aaaaaaaa", "antigravity")];
  cli.processes = [proc(11)];
  cli.plan = { ok: true, blockedOnlyByProcesses: true, target: null, renewalOnly: true };
  cli.autoOutcome = { kind: "stoppedNoSwitch", code: "stoppedNoSwitch", message: "ok", manualResumeRequired: true };
  advance(61);
  await coordinator.tick(agents);
  assert.ok(hasLine(logs, /agy renewal-only run planned/));
  assert.ok(hasLine(logs, /agy stoppedNoSwitch \(renewal only\) no switch was made, 1 idle agent stopped, manualResumeRequired=true, renewal runs held 30 minutes/), logs.join("\n"));
  assert.ok(hasLine(logs, /reload started agent=g1aaaaaa/));
  assert.ok(hasLine(logs, /reopen finished provider=agy/));
  advance(61);
  await coordinator.tick(agents);
  advance(61);
  await coordinator.tick(agents);
  assert.equal(logs.filter((l) => /agy renewal-only plan skipped/.test(l)).length, 1, "the hold is logged once");
  assertLogSafe(logs);
});

test("H-L1: an unlisted agent stays failed and the failed count never goes negative", async () => {
  const ctx = setup();
  ctx.agents.agents = [agent("x1", "antigravity")];
  ctx.cli.processes = [proc(11)];
  await ctx.coordinator.request("agy", target);
  const original = ctx.agents.list.bind(ctx.agents);
  let hide = false;
  ctx.agents.list = async () => (hide ? [] : original());
  const switchOriginal = ctx.cli.switchAccount.bind(ctx.cli);
  ctx.cli.switchAccount = async (p, t, o) => { hide = true; return switchOriginal(p, t, o); };
  await ctx.coordinator.tick(ctx.agents);
  await ctx.coordinator.tick(ctx.agents);
  assert.equal(ctx.coordinator.status().handoffs.agy?.phase, "failed");
  await ctx.coordinator.control("agy", "reopen");
  await ctx.coordinator.tick(ctx.agents);
  assert.ok(!ctx.logs.some((l) => /failed=-\d/.test(l)), ctx.logs.join("\n"));
  const finished = ctx.logs.filter((l) => /reopen finished/.test(l));
  assert.equal(finished.length, 2, ctx.logs.join("\n"));
  assert.ok(finished.every((l) => /skipped=0 failed=1/.test(l)), finished.join("\n"));
});
test("H-L3: agy lines do not claim a closed agent starts on the new login", async () => {
  const { cli, agents, coordinator, logs } = setup();
  agents.agents = [agent("g1", "antigravity"), agent("g2", "antigravity", "closed")];
  cli.processes = [proc(11)];
  await coordinator.request("agy", target);
  await coordinator.tick(agents);
  assert.ok(logs.some((l) => /switch adopted provider=agy .*agents \(counted before the switch\) idle=1 error=0 running=0 closed=1 \(closed: not running\)/.test(l)), logs.join("\n"));
  assert.ok(!logs.some((l) => /provider=agy/.test(l) && /starts on the new login/.test(l)), logs.join("\n"));
});

// Audit 2026-12-24 finding 3: nothing that throws may leave a handoff in "switching".
const readyHandoff = async (provider: "codex" | "agy") => {
  const ctx = setup();
  ctx.agents.agents = [agent("a1", provider === "agy" ? "antigravity" : "codex")];
  if (provider === "agy") ctx.cli.processes = [proc(11)];
  ctx.cli.outcome = { kind: "switched", code: "switched", message: "Switched.", transaction: "T1" };
  await ctx.coordinator.request(provider, target);
  return ctx;
};
type Ready = Awaited<ReturnType<typeof readyHandoff>>;
const failSaveOnce = (ctx: Ready, when: (state: HandoffState) => boolean) => {
  const save = ctx.store.save.bind(ctx.store);
  let failed = false;
  ctx.store.save = async (state) => {
    if (!failed && when(state)) {
      failed = true;
      throw new Error("disk full");
    }
    return save(state);
  };
};
const beforeCli: Record<string, (ctx: Ready, provider: "codex" | "agy") => void> = {
  "the second agent list": (ctx) => {
    const list = ctx.agents.list.bind(ctx.agents);
    let calls = 0;
    ctx.agents.list = async () => {
      if (++calls === 2) throw new Error("timeout");
      return list();
    };
  },
  "the save": (ctx, provider) => failSaveOnce(ctx, (s) => s.handoffs[provider]?.phase === "switching"),
};
const afterCli: Record<string, (ctx: Ready) => void> = {
  "the CLI call itself": (ctx) => {
    const run = ctx.cli.switchAccount.bind(ctx.cli);
    ctx.cli.switchAccount = async (p, t, o) => {
      await run(p, t, o);
      throw new Error("lost");
    };
  },
};
for (const provider of ["codex", "agy"] as const) {
  for (const [name, fail] of Object.entries(beforeCli)) {
    test(`${provider}: a throw in ${name} before the CLI goes back to waiting with nothing stopped, then switches once`, async () => {
      const ctx = await readyHandoff(provider);
      fail(ctx, provider);
      await ctx.coordinator.tick(ctx.agents);
      const h = ctx.coordinator.status().handoffs[provider]!;
      assert.equal(h.phase, "waiting");
      assert.deepEqual(h.affected, []);
      assert.equal(ctx.cli.switches.length, 0);
      await ctx.coordinator.tick(ctx.agents);
      assert.equal(ctx.coordinator.status().handoffs[provider]?.phase, "done");
      assert.equal(ctx.cli.switches.length, 1);
    });
  }
  for (const [name, fail] of Object.entries(afterCli)) {
    test(`${provider}: a throw in ${name} ends uncertain, keeps the agents and never runs the CLI again`, async () => {
      const ctx = await readyHandoff(provider);
      fail(ctx);
      await ctx.coordinator.tick(ctx.agents);
      ctx.faults.settings = false;
      for (let i = 0; i < 3; i++) {
        ctx.advance(3600);
        await ctx.coordinator.tick(ctx.agents);
      }
      const h = ctx.coordinator.status().handoffs[provider]!;
      assert.equal(h.phase, "uncertain");
      assert.deepEqual(h.affected, ["a1"]);
      assert.equal(ctx.store.saved?.handoffs[provider]?.phase, "uncertain");
      assert.equal(ctx.cli.switches.length, 1);
      assert.deepEqual(ctx.agents.reloads, []);
      assert.equal((await ctx.coordinator.control(provider, "reopen")).result.outcome, "success");
    });
  }
}

// Audit 2026-12-24 finding 5: stopped agents stay on record until the owner reopens or dismisses them.
for (const kind of ["stoppedFailed", "uncertain"] as const) {
  for (const way of ["reopen", "dismiss"] as const) {
    test(`agy ${kind}: no new handoff replaces the stopped agents until ${way}`, async () => {
      const { cli, agents, coordinator, advance } = setup();
      agents.agents = [agent("a1", "antigravity"), agent("a2", "antigravity")];
      cli.processes = [proc(11), proc(12)];
      cli.plan = { ok: true, blockedOnlyByProcesses: true, target };
      cli.autoOutcome = { kind, code: kind, message: "Stop failed." };
      advance(61);
      await coordinator.tick(agents);
      const stopped = coordinator.status().handoffs.agy!;
      assert.deepEqual(stopped.affected, ["a1", "a2"]);
      advance(3600);
      await coordinator.tick(agents);
      assert.equal(coordinator.status().handoffs.agy?.id, stopped.id, "no automatic replacement");
      const refused = await coordinator.request("agy", target);
      assert.equal(refused.result.code, "agentsStillClosed");
      assert.match(refused.result.message, /Reopen agents or Dismiss/);
      assert.equal(refused.handoff?.id, stopped.id);
      assert.equal(coordinator.status().handoffs.agy?.id, stopped.id);
      assert.equal((await coordinator.control("agy", way)).result.outcome, "success");
      if (way === "reopen") await coordinator.tick(agents);
      assert.equal((await coordinator.request("agy", target)).result.outcome, "success");
      assert.notEqual(coordinator.status().handoffs.agy?.id, stopped.id);
    });
  }
}
test("agy: after a failed handoff is dismissed, automatic switching starts again", async () => {
  const { cli, agents, coordinator, advance } = setup();
  agents.agents = [agent("a1", "antigravity")];
  cli.processes = [proc(11)];
  cli.plan = { ok: true, blockedOnlyByProcesses: true, target };
  cli.autoOutcome = { kind: "stoppedFailed", code: "stopFailed", message: "Stop failed." };
  advance(61);
  await coordinator.tick(agents);
  await coordinator.control("agy", "dismiss");
  cli.autoOutcome = { kind: "switched", code: "switched", message: "Switched." };
  advance(61);
  await coordinator.tick(agents);
  assert.equal(cli.autoRuns.length, 2);
});

// Audit 2026-12-24 finding 7: the switch already happened, so a reload-only Codex handoff has no waiting deadline.
const queuedReload = async (settings: Partial<HandoffSettings> = {}) => {
  const ctx = setup(settings);
  ctx.agents.agents = [agent("c1", "codex")];
  ctx.cli.events_ = [{ at: 2000, transaction: "T1", target, provider: "codex", kind: "automaticSwitch" }];
  await ctx.coordinator.tick(null);
  return ctx;
};
test("codex reload-only: waits past the idle window for the agent API, then reloads", async () => {
  const { agents, coordinator, advance } = await queuedReload();
  advance(3600);
  await coordinator.tick(null);
  assert.equal(coordinator.status().handoffs.codex?.phase, "waiting");
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads, ["c1"]);
  assert.equal(coordinator.status().handoffs.codex?.phase, "done");
});
test("codex reload-only: a waiting handoff saved on disk has no deadline either", async () => {
  const saved = persisted("waiting", { provider: "codex", target: null, targetAlias: null, trigger: "automaticSwitch", deadline: 999, affected: [], switchKey: "txn:T1" });
  const { agents, coordinator } = setup({}, { ...saved, handoffs: { codex: saved.handoffs.agy, agy: null } });
  agents.agents = [agent("c1", "codex")];
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads, ["c1"]);
});
test("codex reload-only: a newer switch supersedes one that still waits for the agent API", async () => {
  const { cli, agents, coordinator, advance } = await queuedReload();
  cli.events_.push({ at: 3000, transaction: "T2", target, provider: "codex", kind: "automaticSwitch" });
  advance(3600);
  await coordinator.tick(null);
  assert.equal(coordinator.status().handoffs.codex?.switchKey, "txn:T2");
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads, ["c1"]);
});
test("codex reload-only: a pending daemon restart without a new switch does not replace a waiting one", async () => {
  const saved = persisted("waiting", { provider: "codex", target: null, targetAlias: null, trigger: "automaticSwitch", affected: [], switchKey: "txn:T1" });
  const { cli, coordinator } = setup({ restartCodexDaemon: true }, { ...saved, handoffs: { codex: saved.handoffs.agy, agy: null } });
  cli.daemonPending = true;
  await coordinator.tick(null);
  assert.equal(coordinator.status().handoffs.codex?.switchKey, "txn:T1");
});
test("codex handoffs that switch or restart the daemon keep their waiting deadline", async () => {
  const restart = await queuedReload({ restartCodexDaemon: true });
  const manual = setup();
  await manual.coordinator.request("codex", target);
  for (const ctx of [restart, manual]) {
    ctx.advance(3600);
    await ctx.coordinator.tick(null);
    assert.equal(ctx.coordinator.status().handoffs.codex?.phase, "expired");
  }
});

// Audit 2026-12-24 finding 5 follow-up and P7: an agent that is gone or archived is not "still closed".
const agyReopenFailed = async () => {
  const ctx = setup();
  ctx.agents.agents = [agent("a1", "antigravity"), agent("a2", "antigravity")];
  ctx.cli.processes = [proc(11), proc(12)];
  ctx.cli.plan = { ok: true, blockedOnlyByProcesses: true, target };
  ctx.agents.failReload.add("a2");
  ctx.advance(61);
  await ctx.coordinator.tick(ctx.agents);
  assert.equal(ctx.coordinator.status().handoffs.agy?.phase, "failed");
  return ctx;
};
test("an agent archived during the reopen ends the handoff as done, with nothing left to reopen", async () => {
  const { agents, coordinator } = setup();
  agents.agents = [agent("c1", "codex"), agent("c2", "codex")];
  await coordinator.request("codex", target);
  const reload = agents.reload.bind(agents);
  agents.reload = async (id) => {
    agents.agents = agents.agents.filter((a) => a.id !== "c2");
    agents.archived.add("c2");
    return reload(id);
  };
  await coordinator.tick(agents);
  const h = coordinator.status().handoffs.codex!;
  assert.equal(h.phase, "done");
  assert.match(h.message, /Reopened 1 agent.*1 agent is archived/);
  assert.deepEqual(h.affected, ["c1"]);
  assert.equal((await coordinator.control("codex", "reopen")).result.code, "nothingToReopen");
});
test("agy: an agent archived after its failed reload stops blocking; the handoff ends as done", async () => {
  const { cli, agents, coordinator, store, advance } = await agyReopenFailed();
  const id = coordinator.status().handoffs.agy!.id;
  advance(61);
  await coordinator.tick(agents);
  assert.equal(coordinator.status().handoffs.agy?.id, id, "an agent that still exists keeps blocking");
  assert.equal((await coordinator.request("agy", target)).result.code, "agentsStillClosed");
  cli.plan = { ok: true, blockedOnlyByProcesses: false, target: null };
  agents.agents = [agent("a1", "antigravity")];
  agents.archived.add("a2");
  advance(61);
  await coordinator.tick(agents);
  const h = coordinator.status().handoffs.agy!;
  assert.equal(h.phase, "done");
  assert.match(h.message, /1 agent is archived/);
  assert.deepEqual(h.affected, ["a1"]);
  assert.deepEqual(store.saved?.handoffs.agy?.affected, ["a1"]);
  assert.equal((await coordinator.control("agy", "reopen")).result.code, "nothingToReopen");
  assert.equal((await coordinator.request("agy", target)).result.outcome, "success");
});
test("agy: after a plugin restart an archived agent does not block the next automatic switch", async () => {
  const saved = persisted("failed", { code: "reopenFailed", reopened: ["a1"], failedReopen: ["a2"] });
  const { cli, agents, coordinator, advance } = setup({}, saved);
  agents.agents = [agent("a1", "antigravity")];
  agents.archived.add("a2");
  cli.processes = [proc(11)];
  cli.plan = { ok: true, blockedOnlyByProcesses: true, target };
  advance(61);
  await coordinator.tick(agents);
  assert.equal(cli.autoRuns.length, 1);
});
for (const [phase, code] of [["uncertain", "uncertain"], ["failed", "stopFailed"]] as const) {
  test(`agy ${code}: with every stopped agent archived the switch problem stays visible but nothing blocks`, async () => {
    const { agents, coordinator } = setup({}, persisted(phase, { code }));
    agents.archived = new Set(["a1", "a2"]);
    await coordinator.tick(agents);
    const h = coordinator.status().handoffs.agy!;
    assert.equal(h.phase, phase);
    assert.match(h.message, /nothing (left )?to reopen/);
    assert.deepEqual(h.affected, []);
    assert.equal((await coordinator.request("agy", target)).result.outcome, "success");
  });
}
test("agy: a failing archive check keeps the stopped agents on record", async () => {
  const { agents, coordinator } = setup({}, persisted("uncertain"));
  agents.isArchived = async () => Promise.reject(new Error("timeout"));
  await coordinator.tick(agents);
  assert.deepEqual(coordinator.status().handoffs.agy?.affected, ["a1", "a2"]);
});

test("a busy outcome shows the CLI side's own code and message", async () => {
  const { cli, agents, coordinator } = setup();
  agents.agents = [agent("c1", "codex")];
  cli.outcome = { kind: "busy", code: "statusUnreadable", message: "Status is unreadable; retrying." };
  await coordinator.request("codex", target);
  await coordinator.tick(agents);
  const h = coordinator.status().handoffs.codex!;
  assert.equal(h.phase, "waiting");
  assert.equal(h.code, "statusUnreadable");
  assert.equal(h.message, "Status is unreadable; retrying.");
});
test("expiry after waiting for something else than a turn says what it waited for, not that agents were busy", async () => {
  const { cli, agents, coordinator, advance } = setup();
  agents.agents = [agent("c1", "codex")];
  cli.outcome = { kind: "busy", code: "statusUnreadable", message: "Status is unreadable; retrying." };
  await coordinator.request("codex", target);
  await coordinator.tick(agents);
  advance(3600);
  await coordinator.tick(agents);
  const h = coordinator.status().handoffs.codex!;
  assert.equal(h.phase, "expired");
  assert.doesNotMatch(h.message, /busy/);
  assert.match(h.message, /Nothing was switched or reopened.*Status is unreadable/);
});
test("expiry says agents stayed busy only after waiting for a running turn", async () => {
  const busy = setup();
  busy.agents.agents = [agent("a1", "antigravity", "running", true)];
  await busy.coordinator.request("agy", target);
  await busy.coordinator.tick(busy.agents);
  busy.advance(3600);
  await busy.coordinator.tick(busy.agents);
  assert.match(busy.coordinator.status().handoffs.agy!.message, /Agents stayed busy/);
  const never = setup();
  await never.coordinator.request("agy", target);
  never.advance(3600);
  await never.coordinator.tick(null);
  assert.doesNotMatch(never.coordinator.status().handoffs.agy!.message, /busy|idle/);
});
test("an expired daemon restart does not claim that nothing was switched", async () => {
  const { cli, coordinator, advance } = setup({ restartCodexDaemon: true });
  cli.events_ = [{ at: 2000, transaction: "T1", target, provider: "codex", kind: "automaticSwitch" }];
  await coordinator.tick(null);
  advance(3600);
  await coordinator.tick(null);
  const h = coordinator.status().handoffs.codex!;
  assert.equal(h.phase, "expired");
  assert.doesNotMatch(h.message, /Nothing was switched/);
  assert.match(h.message, /daemon was not restarted/);
});

// PR-2: missing from a list is no proof that an agent is gone.
test("agy: a stopped agent left out of one list stays on record, keeps blocking and can be reopened", async () => {
  const { cli, agents, coordinator, store, advance } = setup({}, persisted("failed", { code: "stopFailed" }));
  cli.processes = [proc(11)];
  cli.plan = { ok: true, blockedOnlyByProcesses: true, target };
  agents.agents = [agent("a1", "antigravity")];
  advance(61);
  await coordinator.tick(agents);
  assert.deepEqual(coordinator.status().handoffs.agy?.affected, ["a1", "a2"]);
  assert.equal((await coordinator.request("agy", target)).result.code, "agentsStillClosed");
  assert.equal(cli.autoRuns.length, 0);
  agents.agents = [agent("a1", "antigravity"), agent("a2", "antigravity", "closed")];
  assert.equal((await coordinator.control("agy", "reopen")).result.outcome, "success");
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads, ["a1", "a2"]);
  assert.equal(coordinator.status().handoffs.agy?.phase, "done");
  assert.ok(store.saved);
});
test("agy: an agent left out of the list while reopening can be reopened later", async () => {
  const { agents, coordinator } = setup({}, persisted("reopening"));
  agents.agents = [agent("a1", "antigravity")];
  await coordinator.tick(agents);
  const h = coordinator.status().handoffs.agy!;
  assert.equal(h.phase, "failed");
  assert.deepEqual(h.affected, ["a1", "a2"]);
  assert.deepEqual(h.failedReopen, ["a2"]);
  agents.agents.push(agent("a2", "antigravity", "closed"));
  await coordinator.control("agy", "reopen");
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads, ["a1", "a2"]);
});
test("the Paseo adapter proves archiving per agent with a read, and never with a list", async () => {
  const snapshots: Record<string, unknown> = { old: { agent: { id: "old", archivedAt: "2026-01-01" } }, live: { agent: { id: "live", archivedAt: null } }, deleted: null };
  const port = paseoAgentPort({
    agents: {
      list: async () => ({ entries: [] }),
      ref: (id: string) => ({ refresh: async () => snapshots[id] }),
    },
  })!;
  assert.equal(await port.isArchived!("old"), true);
  assert.equal(await port.isArchived!("live"), false);
  assert.equal(await port.isArchived!("deleted"), false);
});
test("the Paseo adapter fails instead of returning part of the agent list", async () => {
  const port = paseoAgentPort({ agents: { list: async () => ({ entries: [], pageInfo: { hasMore: true, nextCursor: null } }), ref: () => ({}) } })!;
  await assert.rejects(port.list(), /incomplete/i);
});

// PR-3: a failed write during init is retried; it never disables the coordinator or lets the CLI run first.
const failingDisk = (store: MemoryStore) => {
  const save = store.save.bind(store);
  const disk = { full: true };
  store.save = async (state) => {
    if (disk.full) throw new Error("disk full");
    return save(state);
  };
  return disk;
};
test("a failed write of the uncertain state is retried; status shows it meanwhile and the CLI waits", async () => {
  const { cli, agents, coordinator, store } = setup({}, persisted("switching"));
  agents.agents = [agent("a1", "antigravity"), agent("a2", "antigravity")];
  const disk = failingDisk(store);
  await coordinator.init();
  assert.equal(coordinator.status().handoffs.agy?.phase, "uncertain");
  await assert.rejects(coordinator.tick(agents));
  await assert.rejects(coordinator.request("codex", target));
  assert.equal(coordinator.status().handoffs.agy?.code, "interrupted");
  assert.equal(cli.switches.length + cli.eventReads.length, 0);
  disk.full = false;
  assert.equal((await coordinator.control("agy", "reopen")).result.outcome, "success");
  await coordinator.tick(agents);
  assert.deepEqual(agents.reloads, ["a1", "a2"]);
  assert.equal(cli.switches.length, 0);
});
test("a failed first write of the event boundary is retried with the same boundary", async () => {
  const { cli, coordinator, store, advance } = setup();
  const disk = failingDisk(store);
  await assert.rejects(coordinator.tick(null));
  disk.full = false;
  advance(100);
  await coordinator.tick(null);
  assert.equal(store.saved?.eventWatermark, 1000);
  assert.deepEqual(cli.eventReads, [1000]);
});

// R1: after a verified agy switch one agent that was not reloaded must not stop automatic agy switching for the night.
const agySwitched = async (fail: boolean) => {
  const ctx = setup();
  ctx.agents.agents = [agent("a1", "antigravity"), agent("a2", "antigravity")];
  ctx.cli.processes = [proc(11), proc(12)];
  ctx.cli.plan = { ok: true, blockedOnlyByProcesses: true, target };
  if (fail) ctx.agents.failReload.add("a2");
  const run = async (seconds: number) => {
    ctx.advance(seconds);
    await ctx.coordinator.tick(ctx.agents);
    return ctx.coordinator.status().handoffs.agy!;
  };
  return { ...ctx, run };
};
test("agy: an agent that is running after the switch counts as reopened, without a reload", async () => {
  const { agents, cli, run } = await agySwitched(false);
  const auto = cli.agyAutoRunOnce.bind(cli);
  cli.agyAutoRunOnce = async (pids) => {
    agents.agents[1] = agent("a2", "antigravity", "running", true);
    return auto(pids);
  };
  const h = await run(61);
  assert.equal(h.phase, "done");
  assert.deepEqual(h.reopened, ["a1", "a2"]);
  assert.deepEqual(agents.reloads, ["a1"]);
});
test("agy: a failed reload after a verified switch is tried again after 5 minutes", async () => {
  const { agents, run } = await agySwitched(true);
  assert.equal((await run(61)).code, "reopenFailed");
  assert.equal((await run(200)).phase, "failed", "not before 5 minutes");
  agents.failReload.clear();
  const h = await run(101);
  assert.equal(h.phase, "done");
  assert.deepEqual(agents.reloads, ["a1", "a2"]);
});
test("agy: after an hour of failed reloads it stops retrying and no longer blocks", async () => {
  const { agents, coordinator, run, logs } = await agySwitched(true);
  const first = await run(61);
  agents.agents = [agent("a1", "antigravity"), agent("a2", "antigravity")];
  for (let i = 0; i < 11; i++) assert.equal((await run(300)).id, first.id);
  assert.equal((await coordinator.request("agy", target)).result.code, "agentsStillClosed");
  const tries = () => logs.filter((l) => /reload started agent=a2/.test(l)).length;
  assert.equal(tries(), 12);
  agents.failReload.clear();
  const next = await run(301);
  assert.notEqual(next.id, first.id, "the next automatic switch runs");
});
test("agy: the hour survives a restart, and Reopen starts it again", async () => {
  const saved = persisted("failed", { code: "reopenTimeout", reopened: ["a1"], updatedAt: 500 });
  const { agents, coordinator, advance } = setup({}, saved);
  agents.agents = [agent("a1", "antigravity"), agent("a2", "antigravity")];
  agents.failReload.add("a2");
  await coordinator.tick(agents);
  assert.equal(coordinator.status().handoffs.agy?.failedSince, 500);
  advance(3600);
  assert.equal((await coordinator.control("agy", "reopen")).result.outcome, "success");
  await coordinator.tick(agents);
  assert.equal((await coordinator.request("agy", target)).result.code, "agentsStillClosed");
});
for (const [phase, code] of [["uncertain", "uncertain"], ["failed", "stopFailed"], ["failed", "reopenCancelled"]] as const) {
  test(`agy ${code}: is never retried by itself and keeps blocking`, async () => {
    const { agents, coordinator, advance } = setup({}, persisted(phase, { code }));
    agents.agents = [agent("a1", "antigravity"), agent("a2", "antigravity")];
    advance(7200);
    await coordinator.tick(agents);
    assert.deepEqual(agents.reloads, []);
    assert.equal((await coordinator.request("agy", target)).result.code, "agentsStillClosed");
  });
}

// R3 and PR-11: once the CLI has answered, a failing settings read or save must not lose the result.
const failures: Record<string, (ctx: Ready) => void> = {
  "settings read": (ctx) => {
    const run = ctx.cli.switchAccount.bind(ctx.cli);
    ctx.cli.switchAccount = async (p, t, o) => {
      ctx.faults.settings = true;
      return run(p, t, o);
    };
  },
  save: (ctx) => failSaveOnce(ctx, () => ctx.cli.switches.length > 0),
};
for (const provider of ["codex", "agy"] as const) {
  for (const [name, fail] of Object.entries(failures)) {
    test(`${provider}: a failing ${name} after a verified answer still reopens the agents`, async () => {
      const ctx = await readyHandoff(provider);
      fail(ctx);
      await ctx.coordinator.tick(ctx.agents).catch(() => undefined);
      ctx.faults.settings = false;
      await ctx.coordinator.tick(ctx.agents);
      assert.equal(ctx.coordinator.status().handoffs[provider]?.phase, "done");
      assert.equal(ctx.store.saved?.handoffs[provider]?.phase, "done");
      assert.deepEqual(ctx.agents.reloads, ["a1"]);
      assert.equal(ctx.cli.switches.length, 1);
    });
  }
}
test("a save after the answer that keeps failing is written by a later tick", async () => {
  const ctx = await readyHandoff("codex");
  ctx.agents.agents = [];
  const save = ctx.store.save.bind(ctx.store);
  let full = false;
  ctx.store.save = async (s) => (full ? Promise.reject(new Error("disk full")) : save(s));
  const run = ctx.cli.switchAccount.bind(ctx.cli);
  ctx.cli.switchAccount = async (p, t, o) => {
    full = true;
    return run(p, t, o);
  };
  await assert.rejects(ctx.coordinator.tick(ctx.agents));
  full = false;
  await ctx.coordinator.tick(ctx.agents);
  assert.equal(ctx.store.saved?.handoffs.codex?.phase, "done");
});
test("a settings read that fails before the CLI leaves the handoff waiting", async () => {
  const ctx = await readyHandoff("agy");
  ctx.agents.agents = [agent("a1", "antigravity", "running", true)];
  await ctx.coordinator.tick(ctx.agents); // the automatic agy poll reads the settings too; let it run first
  ctx.agents.agents = [agent("a1", "antigravity")];
  ctx.faults.settings = true;
  await ctx.coordinator.tick(ctx.agents);
  assert.equal(ctx.coordinator.status().handoffs.agy?.phase, "waiting");
  assert.equal(ctx.cli.switches.length, 0);
});

// PR-8: a request the owner saw fail must never run, and must not discard what was there.
test("a request that cannot be saved is not run later", async () => {
  const { cli, agents, coordinator, store } = setup();
  agents.agents = [agent("c1", "codex")];
  await coordinator.tick(null);
  const save = store.save.bind(store);
  store.save = async () => Promise.reject(new Error("disk full"));
  await assert.rejects(coordinator.request("codex", target));
  store.save = save;
  await coordinator.tick(agents);
  assert.equal(coordinator.status().handoffs.codex, null);
  assert.equal(cli.switches.length, 0);
});
test("a request that cannot be saved keeps the reload it would have superseded", async () => {
  const { cli, agents, coordinator, store } = setup();
  cli.events_ = [{ at: 2000, transaction: "T1", target, provider: "codex", kind: "automaticSwitch" }];
  agents.agents = [agent("c1", "codex", "running", true)];
  await coordinator.tick(agents);
  const reload = coordinator.status().handoffs.codex!;
  assert.equal(reload.phase, "reopening");
  const save = store.save.bind(store);
  store.save = async () => Promise.reject(new Error("disk full"));
  await assert.rejects(coordinator.request("codex", target));
  store.save = save;
  agents.agents = [agent("c1", "codex")];
  await coordinator.tick(agents);
  assert.equal(coordinator.status().handoffs.codex?.id, reload.id);
  assert.deepEqual(agents.reloads, ["c1"]);
  assert.equal(cli.switches.length, 0);
});

// PR-12: a reload-only handoff follows a switch that already happened.
for (const restartCodexDaemon of [false, true]) {
  test(`cancelling a waiting Codex reload does not claim nothing changed (daemon restart ${restartCodexDaemon})`, async () => {
    const { coordinator } = await queuedReload({ restartCodexDaemon });
    const out = await coordinator.control("codex", "cancel");
    assert.equal(out.result.outcome, "success");
    assert.doesNotMatch(out.result.message, /before anything changed/i);
    assert.match(out.result.message, /login had already changed/);
    assert.equal(/daemon was not restarted/.test(out.result.message), restartCodexDaemon);
  });
}

// R8: a status poll runs init() outside the queue, so init() must never write.
test("a status poll during a running write does not start a second write", async () => {
  const { agents, coordinator, store } = setup();
  agents.agents = [agent("c1", "codex")];
  await coordinator.request("codex", target);
  const save = store.save.bind(store);
  let writing = 0;
  let overlapping = 0;
  let polled = false;
  store.save = async (state) => {
    if (writing++) overlapping++;
    if (!polled) {
      polled = true;
      await coordinator.init(); // the status RPC, every 3 s from an open client
    }
    await save(state);
    writing--;
  };
  await coordinator.tick(agents);
  assert.ok(polled);
  assert.equal(overlapping, 0);
});

// PR-13: the archive check must not take over the tick.
const ids = Array.from({ length: 12 }, (_, i) => `a${i}`);
const watched = () => {
  const ctx = setup({}, persisted("failed", { code: "stopFailed", affected: ids }));
  ctx.agents.agents = ids.map((id) => agent(id, "antigravity"));
  const reads = { total: 0, open: 0, most: 0 };
  ctx.agents.isArchived = async () => {
    reads.total++;
    reads.most = Math.max(reads.most, ++reads.open);
    await new Promise((r) => setTimeout(r, 1));
    reads.open--;
    return false;
  };
  return { ...ctx, reads };
};
test("agy: the stopped agents are checked for archiving at the same time, at most once a minute", async () => {
  const { coordinator, agents, reads, advance } = watched();
  await coordinator.tick(agents);
  assert.equal(reads.total, 12, "the first tick after a restart looks at once");
  assert.equal(reads.most, 12);
  for (let i = 0; i < 11; i++) {
    advance(5);
    await coordinator.tick(agents);
  }
  assert.equal(reads.total, 12, "not again within the minute");
  advance(5);
  await coordinator.tick(agents);
  assert.equal(reads.total, 24);
});
test("agy: a handoff that ends again is checked right away", async () => {
  const { coordinator, agents, reads } = watched();
  await coordinator.tick(agents);
  agents.failReload.add("a0");
  await coordinator.control("agy", "reopen");
  await coordinator.tick(agents);
  assert.equal(coordinator.status().handoffs.agy?.code, "reopenFailed");
  const before = reads.total;
  await coordinator.tick(agents);
  assert.equal(reads.total, before + 1);
});

// Owner rule 2026-12-25: an agy stop that did not hold, with no login written, reopens the agents by itself.
const notSwitched = /^The switch did not happen: agy did not stop, and the login is unchanged\. /;
const notHeld = (retryAt?: number): SwitchOutcome => ({ kind: "stopNotHeld", code: "stopFailed", message: "Some agy sessions did not stop.", ...(retryAt === undefined ? {} : { retryAt }) });
const assertNotSwitched = (h: { message: string; phase: string }) => {
  assert.match(h.message, notSwitched);
  assert.doesNotMatch(h.message, /Done|Switch verified/);
  assert.notEqual(h.phase, "done");
};
const agyPair = () => {
  const ctx = setup();
  ctx.agents.agents = [agent("a1", "antigravity"), agent("a2", "antigravity")];
  ctx.cli.processes = [proc(11), proc(12)];
  const run = async (seconds: number, coordinator = ctx.coordinator) => {
    ctx.advance(seconds);
    await coordinator.tick(ctx.agents);
    return coordinator.status().handoffs.agy!;
  };
  return { ...ctx, run };
};
/** A plugin restart: a new coordinator on the saved state, with the same clock. */
const restarted = (ctx: ReturnType<typeof agyPair>, state: unknown = ctx.store.saved) => {
  const store = new MemoryStore(structuredClone(state));
  const clock = () => (ctx.coordinator as unknown as { now: () => number }).now();
  const coordinator = new HandoffCoordinator(ctx.cli, store, async () => ({ reloadCodexAfterAutomaticSwitch: true, restartCodexDaemon: false, closeAgyForAutomaticSwitch: true, idleWaitMinutes: 30, resumeLimitedCodexAgents: true }), clock, () => "r1", { paseoAnchor: paseoPid, log: () => undefined });
  return { coordinator, store };
};

test("agy manual: a stop that did not hold reopens the agents, says the switch did not happen and never repeats", async () => {
  const { cli, agents, coordinator, run } = agyPair();
  cli.outcome = notHeld();
  await coordinator.request("agy", target);
  const h = await run(0);
  assert.deepEqual(agents.reloads, ["a1", "a2"]);
  assert.equal(h.phase, "failed");
  assert.equal(h.code, "stopFailed");
  assert.equal(h.stopNotHeld, true);
  assert.equal(h.message, "The switch did not happen: agy did not stop, and the login is unchanged. Reopened 2 agents.");
  for (let i = 0; i < 5; i++) await run(300);
  assert.equal(cli.switches.length, 1);
  assert.deepEqual(agents.reloads, ["a1", "a2"]);
  assert.equal((await coordinator.control("agy", "reopen")).result.code, "nothingToReopen");
  assert.equal((await coordinator.request("agy", target)).result.outcome, "success", "nothing is left closed, so nothing blocks");
});

test("agy automatic: a stop that did not hold reopens the agents; no new handoff before retryAt, then agents go on", async () => {
  const { cli, agents, run } = agyPair();
  cli.plan = { ok: true, blockedOnlyByProcesses: true, target };
  cli.autoOutcome = notHeld(1000 + 61 + 900);
  const first = await run(61);
  assert.deepEqual(agents.reloads, ["a1", "a2"]);
  assertNotSwitched(first);
  const reads = cli.planReads;
  assert.equal((await run(899)).id, first.id);
  assert.equal(cli.planReads, reads, "no plan read before retryAt");
  cli.autoOutcome = { kind: "switched", code: "switched", message: "Switched." };
  const next = await run(2);
  assert.notEqual(next.id, first.id);
  assert.equal(next.phase, "done");
  assert.equal(next.stopNotHeld, undefined);
  assert.equal(cli.autoRuns.length, 2);
});

test("agy automatic: without a retryAt the plugin holds for the CLI's 15 minutes itself", async () => {
  const { cli, run } = agyPair();
  cli.plan = { ok: true, blockedOnlyByProcesses: true, target };
  cli.autoOutcome = notHeld();
  await run(61);
  await run(899);
  assert.equal(cli.autoRuns.length, 1);
  await run(2);
  assert.equal(cli.autoRuns.length, 2);
});

test("agy stop not held: a plugin restart during the reopening finishes it and keeps the message and the hold", async () => {
  const ctx = agyPair();
  ctx.cli.plan = { ok: true, blockedOnlyByProcesses: true, target };
  ctx.cli.autoOutcome = notHeld(1000 + 61 + 900);
  // What is on disk when the first agent is being reopened.
  let during: HandoffState | null = null;
  const reload = ctx.agents.reload.bind(ctx.agents);
  ctx.agents.reload = async (id) => {
    during ??= structuredClone(ctx.store.saved);
    return reload(id);
  };
  await ctx.run(61);
  ctx.agents.reloads = [];
  const { coordinator } = restarted(ctx, during);
  const h = await ctx.run(1, coordinator);
  assert.deepEqual(ctx.agents.reloads, ["a1", "a2"]);
  assertNotSwitched(h);
  assert.equal(h.code, "stopFailed");
  await ctx.run(600, coordinator);
  assert.equal(ctx.cli.autoRuns.length, 1, "the hold survives the restart");
  await ctx.run(400, coordinator);
  assert.equal(ctx.cli.autoRuns.length, 2);
});

test("agy stop not held: a failed reload is retried like after a switch and stays 'not switched' through a restart", async () => {
  const ctx = agyPair();
  ctx.cli.outcome = notHeld();
  ctx.agents.failReload.add("a2");
  await ctx.coordinator.request("agy", target);
  const failed = await ctx.run(0);
  assert.equal(failed.code, "reopenFailed");
  assertNotSwitched(failed);
  assert.equal((await ctx.coordinator.request("agy", target)).result.code, "agentsStillClosed");
  const { coordinator } = restarted(ctx);
  assertNotSwitched(await ctx.run(200, coordinator));
  assert.deepEqual(ctx.agents.reloads, ["a1"], "not before 5 minutes");
  ctx.agents.failReload.clear();
  const h = await ctx.run(101, coordinator);
  assert.deepEqual(ctx.agents.reloads, ["a1", "a2"]);
  assertNotSwitched(h);
  assert.equal(h.code, "stopFailed");
  assert.equal(ctx.cli.switches.length, 1);
});

test("agy stop not held: an archived agent, a cancel and a missing agent API never turn it into done", async () => {
  const archived = agyPair();
  archived.cli.outcome = notHeld();
  archived.agents.failReload.add("a2");
  await archived.coordinator.request("agy", target);
  await archived.run(0);
  archived.agents.archived.add("a2");
  archived.agents.agents = [agent("a1", "antigravity")];
  const gone = await archived.run(61);
  assertNotSwitched(gone);
  assert.equal(gone.code, "stopFailed");
  assert.match(gone.message, /Reopened 1 agent; 1 agent is archived/);

  const stuck = agyPair();
  stuck.cli.outcome = notHeld();
  const switchAccount = stuck.cli.switchAccount.bind(stuck.cli);
  let listFails = false;
  stuck.cli.switchAccount = async (p, t, o) => {
    listFails = true;
    return switchAccount(p, t, o);
  };
  const list = stuck.agents.list.bind(stuck.agents);
  stuck.agents.list = async () => (listFails ? Promise.reject(new Error("no api")) : list());
  await stuck.coordinator.request("agy", target);
  const waiting = await stuck.run(0);
  assert.equal(waiting.phase, "reopening");
  assert.equal(waiting.code, "agentApiUnavailable");
  assertNotSwitched(waiting);
  const cancelled = (await stuck.coordinator.control("agy", "cancel")).handoff!;
  assert.equal(cancelled.code, "reopenCancelled");
  assertNotSwitched(cancelled);
  listFails = false;
  assert.equal((await stuck.coordinator.control("agy", "reopen")).result.outcome, "success");
  const reopened = await stuck.run(1);
  assert.deepEqual(stuck.agents.reloads, ["a1", "a2"]);
  assertNotSwitched(reopened);
});
