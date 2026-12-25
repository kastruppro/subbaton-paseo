import test from "node:test";
import assert from "node:assert/strict";
import { scripted, ok, refused } from "./settings-fixtures.js";
import { status } from "./fixtures.js";
import { HandoffCoordinator } from "../server/handoff.js";

const target = "11111111-1111-4111-8111-111111111111";
const withStatus = async (provider: "codex" | "agy") => {
  const ctx = scripted();
  ctx.cli.on(["status"], ok({ ...status, providers: [{ ...status.providers[0], provider }] }));
  await ctx.service.status();
  return ctx;
};

test("handoff switch uses fixed argv and requires post-switch verification", async () => {
  const { cli, service } = await withStatus("agy");
  cli.on(["agy", "switch"], ok({ outcome: "switched", postSwitchVerification: "verified", stoppedProcesses: [{ pid: 1 }] }));
  assert.equal((await service.handoffSwitch("agy", target, { onlyPids: [12, 11] })).kind, "switched");
  assert.deepEqual(cli.calls.at(-1)?.argv, ["agy", "switch", target, "--stop-agy", "--only-pids", "12,11", "--json"]);
  cli.on(["agy", "switch"], ok({ outcome: "switched", postSwitchVerification: "reapplied" }));
  assert.equal((await service.handoffSwitch("agy", target, {})).kind, "switched");
  cli.on(["agy", "switch"], ok({ outcome: "switched" }));
  assert.equal((await service.handoffSwitch("agy", target, {})).kind, "uncertain");
  cli.on(["agy", "switch"], ok({ outcome: "alreadyActive" }));
  assert.equal((await service.handoffSwitch("agy", target, {})).kind, "unchanged");
});

test("Codex handoff passes --restart-daemon only when asked and reports the daemon outcome", async () => {
  const { cli, service } = await withStatus("codex");
  cli.on(["codex", "switch"], ok({ outcome: "switched", postSwitchVerification: "verified", daemonOutcome: "restarted", transaction:"own-txn" }));
  const out = await service.handoffSwitch("codex", target, { restartDaemon: true });
  assert.equal(out.kind, "switched");
  assert.equal(out.daemonOutcome, "restarted");
  assert.equal(out.transaction,"own-txn");
  assert.deepEqual(cli.calls.at(-1)?.argv, ["codex", "switch", target, "--restart-daemon", "--json"]);
});

test("refusals distinguish stopped agy sessions; abnormal results are uncertain", async () => {
  const { cli, service } = await withStatus("agy");
  cli.on(["agy", "switch"], refused("needsLogin"));
  assert.equal((await service.handoffSwitch("agy", target, { onlyPids: [11] })).kind, "refused");
  cli.on(["agy", "switch"], { code: 1, stdout: JSON.stringify({ schemaVersion: 1, ok: false, error: { code: "conflict", stoppedProcesses: [{ pid: 4 }] } }) });
  assert.equal((await service.handoffSwitch("agy", target, { onlyPids: [11] })).kind, "stoppedFailed");
  cli.on(["agy", "switch"], refused("stopFailed"));
  assert.equal((await service.handoffSwitch("agy", target, { onlyPids: [11] })).kind, "stoppedFailed");
  for (const response of [{ code: -2, stdout: "" }, refused("uncertain", 2), { code: 0, stdout: "{" }]) {
    cli.on(["agy", "switch"], response);
    assert.equal((await service.handoffSwitch("agy", target, { onlyPids: [11] })).kind, "uncertain");
  }
});

test("handoff switch refuses unknown targets, foreign flags and concurrent mutations without spawning", async () => {
  const { cli, service } = await withStatus("agy");
  const before = cli.calls.length;
  assert.equal((await service.handoffSwitch("agy", "22222222-2222-4222-8222-222222222222", {})).kind, "refused");
  assert.equal((await service.handoffSwitch("agy", target, { restartDaemon: true })).kind, "refused");
  assert.equal((await service.handoffSwitch("agy", target, { onlyPids: [1] })).kind, "refused");
  assert.equal((await service.handoffSwitch("agy", target, { onlyPids: [5, 5] })).kind, "refused");
  assert.equal((await service.handoffSwitch("agy", target, { onlyPids: Array.from({ length: 65 }, (_, i) => i + 2) })).kind, "refused");
  assert.equal((await service.handoffSwitch("codex", target, {})).code, "statusUnreadable", "no codex row");
  assert.equal((await service.agyAutoRunOnce([])).kind, "refused");
  assert.equal(cli.calls.length, before);
});

test("agy process inventory is read-only and fails closed", async () => {
  const { cli, service } = scripted();
  cli.on(["agy", "processes"], ok({
    processes: [
      { pid: 11, kind: "cli", parentPID: 500, ancestors: [{ pid: 500, executable: "node" }, { pid: 1, executable: "launchd" }], ancestorsComplete: true },
      { pid: 12, ancestors: [{ pid: 900, executable: "zsh" }], ancestorsComplete: false },
      { pid: 13, kind: "desktop" },
    ],
  }));
  assert.deepEqual(await service.agyProcesses(), {
    ok: true,
    processes: [
      { pid: 11, kind: "cli", ancestors: [{ pid: 500, executable: "node" }, { pid: 1, executable: "launchd" }], complete: true },
      { pid: 12, kind: "unknown", ancestors: [{ pid: 900, executable: "zsh" }], complete: false },
      { pid: 13, kind: "desktop", ancestors: null, complete: false },
    ],
  });
  assert.deepEqual(cli.calls.at(-1)?.argv, ["agy", "processes", "--json"]);
  cli.on(["agy", "processes"], refused("storageFailure"));
  assert.deepEqual(await service.agyProcesses(), { ok: false });
  cli.on(["agy", "processes"], ok({ processes: [{ kind: "cli" }] }));
  assert.deepEqual(await service.agyProcesses(), { ok: false });
  cli.on(["agy", "processes"], ok({ processes: "nope" }));
  assert.deepEqual(await service.agyProcesses(), { ok: false });
});

const fail = (code: string, extra: Record<string, unknown> = {}) => ({ code: 1, stdout: JSON.stringify({ schemaVersion: 1, ok: false, error: { code, message: "x", ...extra } }) });

test("agy switch: processesNotAllowed waits, stopRefused closed nothing, stopFailed may have", async () => {
  const { cli, service } = await withStatus("agy");
  cli.on(["agy", "switch"], fail("processesNotAllowed", { processes: [{ pid: 9 }] }));
  assert.equal((await service.handoffSwitch("agy", target, { onlyPids: [11] })).kind, "notAllowed");
  cli.on(["agy", "switch"], fail("stopRefused", { stopAttempted: false }));
  const refusedStop = await service.handoffSwitch("agy", target, { onlyPids: [11] });
  assert.equal(refusedStop.kind, "refused");
  assert.equal(refusedStop.code, "stopRefused");
  cli.on(["agy", "switch"], fail("stopFailed", { stopAttempted: true }));
  assert.equal((await service.handoffSwitch("agy", target, { onlyPids: [11] })).kind, "stopNotHeld");
  // Everything else after a stop stays as doubtful as before: the agents are kept closed.
  for (const [code, extra, kind] of [
    ["stopFailed", { stoppedProcesses: [{ pid: 11 }] }, "stoppedFailed"],
    ["conflict", { stopAttempted: true }, "stoppedFailed"],
    ["processesRunning", { stopAttempted: true }, "stoppedFailed"],
  ] as const) {
    cli.on(["agy", "switch"], fail(code, extra));
    assert.equal((await service.handoffSwitch("agy", target, { onlyPids: [11] })).kind, kind, JSON.stringify([code, extra]));
  }
  cli.on(["agy", "switch"], { ...fail("stopFailed", { stopAttempted: true }), code: 2 });
  assert.equal((await service.handoffSwitch("agy", target, { onlyPids: [11] })).kind, "uncertain");
});

test("agy auto plan and run-once: fixed argv and every outcome mapped", async () => {
  const { cli, service } = await withStatus("agy");
  cli.on(["agy", "auto", "plan"], ok({ blockedOnlyByProcesses: true, targetIfProcessesStopped: target, executionEnabled: true }));
  assert.deepEqual(await service.agyAutoPlan(), { ok: true, blockedOnlyByProcesses: true, target, renewalOnly: false });
  assert.deepEqual(cli.calls.at(-1)?.argv, ["agy", "auto", "plan", "--json"]);
  cli.on(["agy", "auto", "plan"], ok({ blockedOnlyByProcesses: true, targetIfProcessesStopped: target, executionEnabled: false }));
  assert.deepEqual(await service.agyAutoPlan(), { ok: true, blockedOnlyByProcesses: false, target: null, renewalOnly: false });
  // N-M2: renewal needs the sessions stopped, even though no target is known yet
  cli.on(["agy", "auto", "plan"], ok({ blockedOnlyByProcesses: true, stopReason: "renewCandidates", targetIfProcessesStopped: null, executionEnabled: true }));
  assert.deepEqual(await service.agyAutoPlan(), { ok: true, blockedOnlyByProcesses: true, target: null, renewalOnly: true });
  cli.on(["agy", "auto", "plan"], ok({ blockedOnlyByProcesses: true, stopReason: "renewCandidates", targetIfProcessesStopped: null, executionEnabled: false }));
  assert.deepEqual(await service.agyAutoPlan(), { ok: true, blockedOnlyByProcesses: false, target: null, renewalOnly: false }, "same owner settings as today");
  cli.on(["agy", "auto", "plan"], ok({ blockedOnlyByProcesses: true, targetIfProcessesStopped: null, executionEnabled: true }));
  assert.deepEqual(await service.agyAutoPlan(), { ok: true, blockedOnlyByProcesses: false, target: null, renewalOnly: false }, "no target and no renewal reason: nothing to do");
  cli.on(["agy", "auto", "plan"], ok({ outcome: "x" }));
  assert.deepEqual(await service.agyAutoPlan(), { ok: false });

  const run = async (response: unknown) => {
    cli.on(["agy", "auto", "run-once"], response as never);
    return service.agyAutoRunOnce([11, 12]);
  };
  const out = await run(ok({ outcome: "switched", switch: { postSwitchVerification: "verified", stoppedProcesses: [{ pid: 11 }] } }));
  assert.equal(out.kind, "switched");
  assert.deepEqual(cli.calls.at(-1)?.argv, ["agy", "auto", "run-once", "--stop-agy", "--only-pids", "11,12", "--json"]);
  assert.equal((await run(ok({ outcome: "switched", switch: {} }))).kind, "uncertain");
  assert.equal((await run(ok({ outcome: "deferred", reason: "processNotAllowed" }))).kind, "notAllowed");
  assert.equal((await run(ok({ outcome: "deferred", reason: "processStopRefused", stopAttempted: false }))).kind, "notRun");
  const failedStop = await run(ok({ outcome: "deferred", reason: "processStopFailed", stopAttempted: true, retryAt: 5000 }));
  assert.equal(failedStop.kind, "stopNotHeld");
  assert.equal(failedStop.retryAt, 5000);
  assert.equal((await run(ok({ outcome: "deferred", reason: "processStopFailed", retryAt: 5000 }))).kind, "stoppedFailed", "no stopAttempted, no guarantee");
  // The renewal before a switch stops sessions without setting the CLI's hold: its error keeps the agents closed.
  assert.equal((await run(fail("stopFailed", { stopAttempted: true }))).kind, "stoppedFailed");
  assert.equal((await run(ok({ outcome: "failed", failure: "needsLogin" }))).kind, "refused");
  assert.equal((await run(ok({ outcome: "failed", failure: "conflict", stoppedProcesses: [{ pid: 11 }] }))).kind, "stoppedFailed");
  assert.equal((await run(ok({ outcome: "revalidated", reason: "targetUnreadable" }))).kind, "notRun");
  assert.equal((await run(refused("uncertain", 2))).kind, "uncertain");
  // 0.9.6: sessions stopped to renew candidates, then the final policy chose not to switch (real core shape).
  const stoppedNoSwitch = {
    outcome: "stoppedNoSwitch",
    provider: "agy",
    candidateRenewal: { renewed: 1, skipped: 0, failed: 1 },
    stoppedProcesses: [{ pid: 11, conversationID: "160ad118-bc9f-450b-8564-1ebb0a19f07b", identity: "fixture", resumeCommand: "agy --conversation 160ad118-bc9f-450b-8564-1ebb0a19f07b" }],
    resumeCommands: ["agy --conversation 160ad118-bc9f-450b-8564-1ebb0a19f07b"],
    manualResumeRequired: false,
  };
  const noSwitch = await run(ok(stoppedNoSwitch));
  assert.equal(noSwitch.kind, "stoppedNoSwitch");
  assert.equal(noSwitch.code, "stoppedNoSwitch");
  assert.notEqual(noSwitch.kind, "stoppedFailed");
  assert.equal((await run(ok({ ...stoppedNoSwitch, manualResumeRequired: true }))).kind, "stoppedNoSwitch", "manual resume is the owner's, the Paseo agents are still reopened");
  // no stopped session reported: nothing to resume and the outcome is not trusted
  assert.equal((await run(ok({ ...stoppedNoSwitch, stoppedProcesses: [], resumeCommands: [] }))).kind, "uncertain");
  // N-M1: sessions were stopped, then the nested run found auto off or paused (the core does not rewrite those): still reopened.
  for (const outcome of ["paused", "off", "held", "stay", "revalidated"])
    assert.equal((await run(ok({ ...stoppedNoSwitch, outcome }))).kind, "stoppedNoSwitch", outcome);
  assert.equal((await run(ok({ ...stoppedNoSwitch, outcome: "deferred", reason: "busy" }))).kind, "stoppedNoSwitch", "never notRun when sessions were stopped");
  const noMeta = { ...stoppedNoSwitch, outcome: "paused" } as Record<string, unknown>;
  delete noMeta.resumeCommands; delete noMeta.manualResumeRequired;
  assert.equal((await run(ok(noMeta))).kind, "uncertain", "stopped sessions without resume metadata are not trusted");
  assert.equal((await run(ok({ outcome: "paused" }))).kind, "notRun", "nothing stopped: still notRun");
  assert.equal((await run(ok({ ...stoppedNoSwitch, manualResumeRequired: true }))).manualResumeRequired, true);
  assert.equal((await run(ok({ outcome: "uncertain", reason: "replanFailed", stoppedProcesses: stoppedNoSwitch.stoppedProcesses }))).kind, "uncertain");
});

test("agy run-once with --stop-agy gets the long renewal timeout; a timeout is uncertain, never 'nothing stopped'", async () => {
  const { agyRunOnceTimeoutMs } = await import("../server/service.js");
  assert.equal(agyRunOnceTimeoutMs, 600_000);
  const { cli, service } = await withStatus("agy");
  cli.on(["agy", "auto", "run-once"], ok({ outcome: "stay" }));
  await service.agyAutoRunOnce([11]);
  assert.equal(cli.calls.at(-1)?.timeout, 600_000);
  // the manual handoff switch does not renew and keeps the normal timeout
  cli.on(["agy", "switch"], ok({ outcome: "switched", postSwitchVerification: "verified" }));
  await service.handoffSwitch("agy", target, { onlyPids: [11] });
  assert.equal(cli.calls.at(-1)?.timeout, 120_000);
  cli.on(["agy", "auto", "run-once"], { code: -2, stdout: "" } as never);
  const out = await service.agyAutoRunOnce([11]);
  assert.equal(out.kind, "uncertain");
  assert.doesNotMatch(out.message, /Nothing was stopped/);
});

test("codex daemon pending and restart: fixed argv, fail closed", async () => {
  const { cli, service } = await withStatus("codex");
  cli.on(["codex", "processes"], ok({ daemonRestartPending: true }));
  assert.equal(await service.codexDaemonPending(), true);
  assert.deepEqual(cli.calls.at(-1)?.argv, ["codex", "processes", "--json"]);
  cli.on(["codex", "processes"], ok({ daemonRestartPending: null }));
  assert.equal(await service.codexDaemonPending(), null);
  cli.on(["codex", "processes"], refused("busy"));
  assert.equal(await service.codexDaemonPending(), "busy");
  cli.on(["codex", "daemon", "restart"], ok({ outcome: "restarted", daemonOutcome: "restarted" }));
  assert.equal(await service.codexDaemonRestart(), "restarted");
  assert.deepEqual(cli.calls.at(-1)?.argv, ["codex", "daemon", "restart", "--if-pending", "--json"]);
  cli.on(["codex", "daemon", "restart"], ok({ outcome: "notPending", daemonOutcome: "notPending" }));
  assert.equal(await service.codexDaemonRestart(), "notPending");
  cli.on(["codex", "daemon", "restart"], ok({ outcome: "pending", daemonOutcome: "pending" }));
  assert.equal(await service.codexDaemonRestart(), "pending");
  cli.on(["codex", "daemon", "restart"], ok({ outcome: "weird" }));
  assert.equal(await service.codexDaemonRestart(), "unknown");
  cli.on(["codex", "daemon", "restart"], { code: -2, stdout: "" });
  assert.equal(await service.codexDaemonRestart(), "unknown");
});


test("after a restart the target check reads the status; the switch itself never reads", async () => {
  const { cli, service } = scripted();
  cli.on(["status"], ok({ ...status, providers: [{ ...status.providers[0], provider: "codex" }] }));
  cli.on(["codex", "switch"], ok({ outcome: "switched", postSwitchVerification: "verified" }));
  assert.equal((await service.handoffSwitch("codex", target, {})).code, "statusUnreadable");
  assert.equal(cli.calls.length, 0);
  assert.equal(await service.checkTarget("codex", target), null);
  assert.equal((await service.handoffSwitch("codex", target, {})).kind, "switched");
  assert.deepEqual(cli.calls.map((c) => c.argv[0]), ["status", "codex"]);
  // A target the loaded status does not know is refused.
  assert.equal((await service.checkTarget("codex", "22222222-2222-4222-8222-222222222222"))?.kind, "refused");
});

test("an unreadable status is retried later, not called an unknown account", async () => {
  const { cli, service, advance } = scripted();
  cli.on(["status"], refused("storageFailure"));
  const out = await service.checkTarget("codex", target);
  assert.equal(out?.kind, "busy");
  assert.equal(out?.code, "statusUnreadable");
  assert.doesNotMatch(out!.message, /known saved account/);
  advance();
  cli.on(["status"], ok({ ...status, providers: [{ ...status.providers[0], provider: "codex" }] }));
  assert.equal(await service.checkTarget("codex", target), null);
});

// PR-1: nothing slow may sit between the final idle check and the CLI.
const restartedCoordinator = (provider: "codex" | "agy") => {
  const ctx = scripted();
  let now = 1000;
  const coordinator = new HandoffCoordinator(
    ctx.service.handoffCli(),
    { load: async () => null, save: async () => {} },
    async () => ({ reloadCodexAfterAutomaticSwitch: true, restartCodexDaemon: provider === "codex", closeAgyForAutomaticSwitch: true, idleWaitMinutes: 30, resumeLimitedCodexAgents: false }),
    () => now,
    undefined,
    { log: () => {} },
  );
  return { ...ctx, coordinator, later: (s: number) => (now += s) };
};
test("after a restart the status is read before the last idle check, never between it and the switch", async () => {
  const { cli, service, coordinator } = restartedCoordinator("codex");
  cli.on(["status"], ok({ ...status, providers: [{ ...status.providers[0], provider: "codex" }] }));
  cli.on(["codex", "switch"], ok({ outcome: "switched", postSwitchVerification: "verified" }));
  await service.status();
  await coordinator.request("codex", target);
  service.configurationChanged(); // as after a plugin restart: no status in memory
  const atList: number[] = [];
  await coordinator.tick({
    list: async () => {
      atList.push(cli.calls.length);
      return [{ id: "c1", provider: "codex", status: "idle", activeTurn: false }];
    },
    reload: async () => {},
  });
  assert.equal(cli.calls.at(-1)?.argv[0], "codex");
  assert.equal(atList[1], cli.calls.length - 1, "the switch is the only CLI call after the final idle check");
});

// PR-4: the aggregate status succeeds although one provider row cannot be read.
for (const [name, rows] of [
  ["unavailable", [{ provider: "agy", cacheStatus: "unavailable", accounts: [] }]],
  ["missing", [{ provider: "agy", cacheStatus: "missing", accounts: [] }]],
  ["absent", []],
] as const) {
  test(`an agy status row that is ${name} keeps the handoff waiting, is read again and is named at expiry`, async () => {
    const { cli, service, advance, coordinator, later } = restartedCoordinator("agy");
    cli.on(["status"], ok({ ...status, providers: rows }));
    cli.on(["agy", "processes"], ok({ processes: [] }));
    cli.on(["agy", "switch"], ok({ outcome: "switched", postSwitchVerification: "verified" }));
    await service.status(); // cached as the known status
    assert.equal((await service.handoffSwitch("agy", target, {})).code, "statusUnreadable");
    const healthy = ok({ ...status, providers: [{ ...status.providers[0], provider: "agy" }] });
    const port = { list: async () => [], reload: async () => {} };
    // Queue it while the row is readable, then lose the row, as after a plugin restart.
    advance();
    cli.on(["status"], healthy);
    await service.status();
    await coordinator.request("agy", target);
    advance();
    cli.on(["status"], ok({ ...status, providers: rows }));
    await service.status();
    await coordinator.tick(port);
    assert.equal(coordinator.status().handoffs.agy?.phase, "waiting");
    assert.equal(coordinator.status().handoffs.agy?.code, "statusUnreadable");
    advance();
    cli.on(["status"], healthy);
    await coordinator.tick(port);
    assert.equal(coordinator.status().handoffs.agy?.phase, "done");
    // Never readable again: the expiry says why it waited.
    await coordinator.control("agy", "dismiss");
    await coordinator.request("agy", target);
    advance();
    cli.on(["status"], ok({ ...status, providers: rows }));
    await service.status();
    await coordinator.tick(port);
    later(3600);
    await coordinator.tick(port);
    const h = coordinator.status().handoffs.agy!;
    assert.equal(h.phase, "expired");
    assert.match(h.message, rows.length ? new RegExp(`agy status is ${name}`) : /no agy status/);
  });
}

// R6: the CLI can answer busy too (the poller holds the login lock); that is no reason to give up.
test("a CLI busy answer with nothing stopped keeps the handoff waiting", async () => {
  const { cli, service } = await withStatus("agy");
  cli.on(["agy", "switch"], refused("busy"));
  cli.on(["agy", "auto", "run-once"], refused("busy"));
  assert.equal((await service.handoffSwitch("agy", target, { onlyPids: [11] })).kind, "busy");
  assert.equal((await service.agyAutoRunOnce([11])).kind, "busy");
  cli.on(["agy", "switch"], { code: 1, stdout: JSON.stringify({ schemaVersion: 1, ok: false, error: { code: "busy", stoppedProcesses: [{ pid: 11 }] } }) });
  assert.equal((await service.handoffSwitch("agy", target, { onlyPids: [11] })).kind, "stoppedFailed");
});
