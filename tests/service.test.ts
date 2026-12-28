import test from "node:test";
import assert from "node:assert/strict";
import { SubBatonService, type CliExecutor } from "../server/service.js";
import { refreshRpc } from "../shared/contracts.js";
import { status, setup, accountId } from "./fixtures.js";
test("status cache coalesces requests and expires without provider calls", async () => {
  const { cli, service, advance } = setup();
  await Promise.all([service.status(), service.status()]);
  assert.equal(cli.calls.length, 1);
  await service.status();
  assert.equal(cli.calls.length, 1);
  advance();
  await service.status();
  assert.equal(cli.calls.length, 2);
  assert.deepEqual(cli.calls[0], {
    binary: "/fixture/subbaton",
    argv: ["status", "--json"],
  });
});
test("named switches use argv only; Claude prefix is omitted and agy never stops/reopens", async () => {
  for (const provider of ["claude", "codex", "agy"] as const) {
    const { cli, service } = setup();
    cli.response = {
      code: 0,
      stdout: JSON.stringify({
        schemaVersion: 1,
        ok: true,
        result: {
          ...status,
          providers: [{ ...status.providers[0], provider }],
        },
      }),
    };
    await service.status();
    cli.response = {
      code: 0,
      stdout: JSON.stringify({
        schemaVersion: 1,
        ok: true,
        result: { outcome: "switched" },
      }),
    };
    const result = await service.switch({
      provider,
      target: accountId,
    });
    assert.equal(result.outcome, "success");
    assert.deepEqual(cli.calls[1]?.argv, [
      ...(provider === "claude" ? [] : [provider]),
      "switch",
      accountId,
      "--json",
    ]);
  }
});
test("exit 2 is uncertain and never retried", async () => {
  const { cli, service } = setup();
  cli.response = {
    code: 2,
    stdout: JSON.stringify({
      schemaVersion: 1,
      ok: false,
      error: { code: "uncertain", message: "secret-should-not-leak" },
      result: { outcome: "uncertain" },
    }),
  };
  const result = await service.strategy({
    provider: "claude",
    strategy: "best",
  });
  assert.equal(result.outcome, "uncertain");
  assert.equal(cli.calls.length, 1);
  assert.ok(!JSON.stringify(result).includes("secret"));
});
test("malformed/unsupported envelopes and process errors are redacted", async () => {
  for (const stdout of [
    "secret-token",
    JSON.stringify({ schemaVersion: 2, ok: true, result: status }),
    JSON.stringify({
      schemaVersion: 1,
      ok: true,
      result: { ...status, accessToken: "secret-token" },
    }),
  ]) {
    const { cli, service } = setup();
    cli.response = { code: 0, stdout };
    const result = await service.status();
    assert.ok(!JSON.stringify(result).includes("secret-token"));
  }
});
test("refresh acts only on active providers and invalidates status cache", async () => {
  const { cli, service } = setup();
  await service.status();
  const result = await service.refresh();
  assert.equal(result.length, 1);
  assert.deepEqual(cli.calls[1]?.argv, ["usage", accountId, "--refresh", "--json"]);
  await service.status();
  assert.deepEqual(cli.calls.at(-1)?.argv, ["status", "--json"]);
});
test("quota strategies belong to Claude; no unsupported command is spawned", async () => {
  const { cli, service } = setup();
  assert.equal(
    (await service.strategy({ provider: "codex", strategy: "best" })).outcome,
    "error",
  );
  assert.equal(cli.calls.length, 0);
});
test("a timed-out child is uncertain, not silently retried", async () => {
  const { cli, service } = setup();
  cli.response = { code: -2, stdout: "" };
  assert.equal(
    (await service.strategy({ provider: "claude", strategy: "best" })).outcome,
    "uncertain",
  );
  assert.equal(cli.calls.length, 1);
});
test("refresh reports throttling instead of implying fresh quota", async () => {
  const { cli, service } = setup();
  await service.status();
  cli.response = {
    code: 0,
    stdout: JSON.stringify({
      schemaVersion: 1,
      ok: true,
      result: { status: "rate-limited" },
    }),
  };
  const results = await service.refresh();
  assert.equal(results[0]?.result.outcome, "unchanged");
  assert.equal(results[0]?.result.code, "rateLimited");
});
test("switch rejects flag/control injection without spawning", async () => {
  const { cli, service } = setup();
  for (const target of ["--stop-agy", "bad\nvalue"])
    assert.equal(
      (await service.switch({ provider: "agy", target })).outcome,
      "error",
    );
  assert.equal(cli.calls.length, 0);
});

// Switch to best account for Codex and agy: an explicit dry run names the target (UI v2).
const codexA = "22222222-2222-4222-8222-222222222222";
const codexB = "33333333-3333-4333-8333-333333333333";
const codexStatus = {
  cacheOnly: true,
  generatedAt: 20,
  providers: [
    {
      provider: "codex",
      cacheStatus: "available",
      updatedAt: 20,
      accounts: [codexA, codexB].map((id, i) => ({
        id, alias: i ? "Solo" : "Team", email: null, active: i === 0, enabled: true, health: "ok",
        plan: null, loginExpiresAt: null, usageStatus: "ok", windows: [],
      })),
    },
  ],
};
const reply = (result: unknown, code = 0) => ({
  code,
  stdout: JSON.stringify({ schemaVersion: 1, ok: code === 0, result }),
});
async function previewSetup(result: unknown, code = 0) {
  const ctx = setup();
  ctx.cli.response = reply(codexStatus);
  await ctx.service.status();
  ctx.cli.response = reply(result, code);
  return ctx;
}
test("best preview runs '<provider> best --dry-run --json' and names a different known target", async () => {
  const { cli, service } = await previewSetup({ outcome: "dryRun", target: codexB, alias: "ignored" });
  const r = await service.strategyPreview({ provider: "codex", strategy: "best" });
  assert.deepEqual(cli.calls.at(-1)?.argv, ["codex", "best", "--dry-run", "--json"]);
  assert.equal(r.outcome, "target");
  assert.equal(r.target, codexB);
  assert.equal(r.alias, "Solo");
});
test("best preview reports the active account kept, or no candidate, in one line", async () => {
  let ctx = await previewSetup({ outcome: "unchanged", target: codexA });
  let r = await ctx.service.strategyPreview({ provider: "codex", strategy: "best" });
  assert.equal(r.outcome, "unchanged");
  ctx = await previewSetup({ outcome: "no-candidate" });
  r = await ctx.service.strategyPreview({ provider: "codex", strategy: "best" });
  assert.equal(r.outcome, "none");
  ctx = await previewSetup({ outcome: "dryRun", target: codexA });
  r = await ctx.service.strategyPreview({ provider: "codex", strategy: "best" });
  assert.equal(r.outcome, "unchanged");
});
test("best preview never trusts an unknown target and never runs for Claude or bad input", async () => {
  const { cli, service } = await previewSetup({ outcome: "dryRun", target: "44444444-4444-4444-8444-444444444444" });
  const r = await service.strategyPreview({ provider: "codex", strategy: "best" });
  assert.equal(r.outcome, "error");
  assert.equal(r.target, undefined);
  const before = cli.calls.length;
  assert.equal((await service.strategyPreview({ provider: "claude", strategy: "best" } as never)).outcome, "error");
  assert.equal((await service.strategyPreview({ provider: "agy", strategy: "rotate" } as never)).outcome, "error");
  assert.equal(cli.calls.length, before);
});
test("best preview surfaces CLI refusals and does not switch", async () => {
  const ctx = setup();
  ctx.cli.response = reply(codexStatus);
  await ctx.service.status();
  ctx.cli.response = { code: 1, stdout: JSON.stringify({ schemaVersion: 1, ok: false, error: { code: "recoveryRequired", message: "x" } }) };
  const r = await ctx.service.strategyPreview({ provider: "codex", strategy: "best" });
  assert.equal(r.outcome, "error");
  assert.ok(ctx.cli.calls.every((c) => !c.argv.includes("switch")));
});
test("best preview works for agy when the status knows the account", async () => {
  const ctx = setup();
  const agy = structuredClone(codexStatus) as any;
  agy.providers[0].provider = "agy";
  ctx.cli.response = reply(agy);
  await ctx.service.status();
  ctx.cli.response = reply({ outcome: "dryRun", target: codexB, canSwitch: false, wouldStop: false });
  const r = await ctx.service.strategyPreview({ provider: "agy", strategy: "best" });
  assert.deepEqual(ctx.cli.calls.at(-1)?.argv, ["agy", "best", "--dry-run", "--json"]);
  assert.equal(r.outcome, "target");
});

// 0.9.6: refresh reads every enabled account, the active one first, one CLI call each.
import { scripted, ScriptedCLI, ok as okReply } from "./settings-fixtures.js";
const acc = (id: string, alias: string, patch: Record<string, unknown> = {}) => ({ ...status.providers[0]!.accounts[0]!, id, alias, active: false, enabled: true, ...patch });
const idA = "11111111-1111-4111-8111-111111111111", idB = "22222222-2222-4222-8222-222222222222", idC = "33333333-3333-4333-8333-333333333333", idD = "44444444-4444-4444-8444-444444444444";
const multi = {
  ...status,
  providers: [
    { ...status.providers[0], provider: "claude", accounts: [acc(idA, "c1", { active: true })] },
    { ...status.providers[0], provider: "codex", accounts: [acc(idB, "x-other"), acc(idC, "x-active", { active: true }), acc(idD, "x-off", { enabled: false })] },
  ],
};
const usageCalls = (cli: { calls: { argv: string[] }[] }) => cli.calls.map((c) => c.argv).filter((a) => a.includes("usage"));
test("refresh-all issues one call per enabled account, the active one first, and skips disabled accounts", async () => {
  const { cli, service } = scripted();
  cli.on(["status"], okReply(multi));
  cli.on((argv) => argv.includes("usage"), okReply({ status: "ok" }));
  const results = await service.refresh();
  assert.deepEqual(usageCalls(cli), [
    ["usage", idA, "--refresh", "--json"],
    ["codex", "usage", idC, "--refresh", "--json"],
    ["codex", "usage", idB, "--refresh", "--json"],
  ]);
  assert.deepEqual(results.map((r) => [r.provider, r.result.outcome]), [["claude", "success"], ["codex", "success"]]);
});
test("a failure for one account does not stop the others and is reported briefly per provider", async () => {
  const { cli, service } = scripted();
  cli.on(["status"], okReply(multi));
  cli.on((argv) => argv.includes("usage"), (argv) => okReply({ status: argv.includes(idC) ? "rate-limited" : "ok" }));
  const results = await service.refresh();
  assert.equal(usageCalls(cli).length, 3, "the other account is still read");
  const codex = results.find((r) => r.provider === "codex")!;
  assert.equal(codex.result.outcome, "unchanged");
  assert.match(codex.result.message, /x-active/);
  assert.match(codex.result.message, /1 of 2/);
  assert.equal(results.find((r) => r.provider === "claude")!.result.outcome, "success");
});
test("the per-account refresh sends the right argv and refuses unknown, disabled or malformed accounts", async () => {
  const { cli, service } = scripted();
  cli.on(["status"], okReply(multi));
  cli.on((argv) => argv.includes("usage"), okReply({ status: "ok" }));
  assert.equal((await service.refreshAccount({ provider: "codex", account: idB })).outcome, "success");
  assert.deepEqual(usageCalls(cli), [["codex", "usage", idB, "--refresh", "--json"]]);
  assert.equal((await service.refreshAccount({ provider: "claude", account: idA })).outcome, "success");
  assert.deepEqual(usageCalls(cli).at(-1), ["usage", idA, "--refresh", "--json"]);
  const before = usageCalls(cli).length;
  for (const input of [{ provider: "codex", account: idD }, { provider: "codex", account: "55555555-5555-4555-8555-555555555555" }, { provider: "codex", account: "--refresh" }, { provider: "claude", account: idB }])
    assert.equal((await service.refreshAccount(input)).outcome, "error", JSON.stringify(input));
  assert.equal(usageCalls(cli).length, before, "nothing was spawned");
});

// 0.9.6 review lows
test("P-L1: expected inactive states are informational, not failures in 'Read N of M'", async () => {
  for (const state of ["access-token-expired", "needs-renewal"]) {
    const { cli, service } = scripted();
    cli.on(["status"], okReply(multi));
    cli.on((argv) => argv.includes("usage"), (argv) => okReply({ status: argv.includes(idB) ? state : "ok" }));
    const codex = (await service.refresh()).find((r) => r.provider === "codex")!;
    assert.equal(codex.result.outcome, "success", state);
    assert.doesNotMatch(codex.result.message, /\d of \d/);
    assert.match(codex.result.message, /x-other/);
  }
  const { cli, service } = scripted();
  cli.on(["status"], okReply(multi));
  cli.on((argv) => argv.includes("usage"), (argv) => okReply({ status: argv.includes(idB) ? "access-token-expired" : "rate-limited" }));
  const codex = (await service.refresh()).find((r) => r.provider === "codex")!;
  assert.equal(codex.result.outcome, "unchanged");
  assert.match(codex.result.message, /x-active/);
  assert.doesNotMatch(codex.result.message, /x-other/, "the expected state is not listed as a failure");
});
test("P-L3: a usage read that times out is a read-only uncertainty, not a recovery instruction", async () => {
  const { cli, service } = scripted();
  cli.on(["status"], okReply(multi));
  cli.on((argv) => argv.includes("usage"), { code: -2, stdout: "" } as never);
  const results = await service.refresh();
  for (const r of results) {
    assert.doesNotMatch(r.result.message, /recovery/i);
    assert.match(r.result.message, /Retry shortly|nothing was changed/);
  }
  const one = await service.refreshAccount({ provider: "codex", account: idB });
  assert.doesNotMatch(one.message, /recovery/i);
});
test("P-L4: a second refresh while one runs answers one busy reply and reads nothing extra", async () => {
  const { cli, service } = scripted();
  cli.on(["status"], okReply(multi));
  cli.on((argv) => argv.includes("usage"), okReply({ status: "ok" }));
  const [first, second] = await Promise.all([service.refresh(), service.refresh()]);
  assert.equal(first.length, 2);
  assert.equal(second.length, 1);
  assert.equal(second[0]!.result.code, "busy");
  assert.equal(usageCalls(cli).length, 3);
  assert.doesNotMatch(second[0]!.result.message, /Read 0/);
});

// "Refresh usage" must answer before Paseo drops the request at 60 seconds.
test("refresh-all starts no new read after 40 seconds and says how many accounts were not read", async () => {
  for (const [seconds, reads, message] of [
    [20, 2, "1 account was not read, because the network is slow. Try again in a few minutes."],
    [40, 1, "2 accounts were not read, because the network is slow. Try again in a few minutes."],
  ] as const) {
    const { cli, service, advance } = scripted();
    cli.on(["status"], okReply(multi));
    cli.on((argv) => argv.includes("usage"), () => {
      advance(seconds * 1000);
      return okReply({ status: "ok" });
    });
    const results = await service.refresh();
    assert.equal(usageCalls(cli).length, reads);
    assert.deepEqual(results.at(-1), { provider: null, result: { outcome: "error", code: "timeRanOut", message } });
    assert.equal(results[0]?.result.outcome, "success", "what was read is still reported");
  }
});
test("refresh-all within 40 seconds reads every account and adds no line", async () => {
  const { cli, service, advance } = scripted();
  cli.on(["status"], okReply(multi));
  cli.on((argv) => argv.includes("usage"), () => {
    advance(19_999);
    return okReply({ status: "ok" });
  });
  const results = await service.refresh();
  assert.equal(usageCalls(cli).length, 3);
  assert.ok(results.every((r) => r.provider !== null));
});

// A started read gets only the time that is left of 55 seconds, so the answer beats Paseo's 60.
const usageTimeouts = (cli: { calls: { argv: string[]; timeout: number }[] }) => cli.calls.filter((c) => c.argv.includes("usage")).map((c) => c.timeout);
/** A usage read that never answers: the runner stops it after the timeout it was given. */
const hang = (cli: { calls: { timeout: number }[] }, advance: (ms: number) => void) => () => {
  advance(cli.calls.at(-1)!.timeout);
  return { code: -2, stdout: "" };
};
const notReadLine = (count: number) => ({
  provider: null,
  result: { outcome: "error", code: "timeRanOut", message: `${count === 1 ? "1 account was" : `${count} accounts were`} not read, because the network is slow. Try again in a few minutes.` },
});
test("a read that starts at 39 seconds and hangs is stopped at 55 and counted as not read", async () => {
  const { cli, service, advance } = scripted();
  cli.on(["status"], okReply(multi));
  cli.on((argv) => argv.includes("usage"), (argv) => {
    if (!argv.includes(idA)) return hang(cli, advance)();
    advance(39_000);
    return okReply({ status: "ok" });
  });
  const results = await service.refresh();
  assert.deepEqual(usageTimeouts(cli), [55_000, 16_000], "no third read is started");
  assert.deepEqual(results.map((r) => [r.provider, r.result.outcome]), [["claude", "success"], [null, "error"]]);
  assert.deepEqual(results.at(-1), notReadLine(2));
});
test("one slow first read leaves a message about every account, not an uncertain result", async () => {
  const { cli, service, advance } = scripted();
  cli.on(["status"], okReply(multi));
  cli.on((argv) => argv.includes("usage"), hang(cli, advance));
  const results = await service.refresh();
  assert.deepEqual(usageTimeouts(cli), [55_000]);
  assert.deepEqual(results, [notReadLine(3)]);
  assert.deepEqual(refreshRpc.output.parse(results), results);
});
test("a slow status read and a slow trust check come out of the time for the reads", async () => {
  const cli = new ScriptedCLI();
  let now = 0;
  const advance = (ms: number) => void (now += ms);
  const service = new SubBatonService(cli, async () => {
    advance(5_000);
    return "/fixture/subbaton";
  }, () => now);
  cli.on(["status"], () => {
    advance(8_000);
    return okReply(multi);
  });
  cli.on((argv) => argv.includes("usage"), hang(cli, advance));
  const results = await service.refresh();
  assert.deepEqual(usageTimeouts(cli), [37_000], "55 s minus 13 s for the status and 5 s for this read's trust check");
  assert.equal(now, 55_000);
  assert.deepEqual(results, [notReadLine(3)]);
});
test("no read is started when the trust check used up the time", async () => {
  const cli = new ScriptedCLI();
  let now = 0, checks = 0;
  const service = new SubBatonService(cli, async () => {
    if (++checks > 1) now += 56_000;
    return "/fixture/subbaton";
  }, () => now);
  cli.on(["status"], okReply(multi));
  const results = await service.refresh();
  // A timeout of zero would mean no timeout at all to the runner.
  assert.deepEqual(usageTimeouts(cli), []);
  assert.deepEqual(results, [notReadLine(3)]);
});
test("a wall clock that is set back gives a started read no extra time", async (t) => {
  let elapsed = 0, wall = 1_800_000_000_000;
  t.mock.method(performance, "now", () => elapsed);
  t.mock.method(Date, "now", () => wall);
  const advance = (ms: number) => {
    elapsed += ms;
    wall += ms;
  };
  const cli = new ScriptedCLI();
  // No clock of its own: the default is what is tested.
  const service = new SubBatonService(cli, async () => "/fixture/subbaton");
  cli.on(["status"], okReply(multi));
  cli.on((argv) => argv.includes("usage"), (argv) => {
    if (!argv.includes(idA)) return hang(cli, advance)();
    advance(39_000);
    wall -= 30_000;
    return okReply({ status: "ok" });
  });
  const results = await service.refresh();
  assert.deepEqual(usageTimeouts(cli), [55_000, 16_000]);
  assert.deepEqual(results.at(-1), notReadLine(2));
});
test("when all is fast nothing changes, and one account's refresh keeps its 120 seconds", async () => {
  const { cli, service } = scripted();
  cli.on(["status"], okReply(multi));
  cli.on((argv) => argv.includes("usage"), okReply({ status: "ok" }));
  const results = await service.refresh();
  assert.deepEqual(results.map((r) => [r.provider, r.result.outcome]), [["claude", "success"], ["codex", "success"]]);
  assert.deepEqual(usageTimeouts(cli), [55_000, 55_000, 55_000]);
  await service.refreshAccount({ provider: "codex", account: idB });
  assert.equal(usageTimeouts(cli).at(-1), 120_000);
});
// The client throws away an answer that does not pass the RPC contract, so every answer must pass it.
test("refresh-all with three providers and an account left unread passes the RPC contract", async () => {
  const { cli, service, advance } = scripted();
  const agy = { ...status.providers[0], provider: "agy", accounts: [acc(idD, "a1", { active: true }), acc("55555555-5555-4555-8555-555555555555", "a2")] };
  const codex = { ...status.providers[0], provider: "codex", accounts: [acc(idC, "x1", { active: true })] };
  cli.on(["status"], okReply({ ...status, providers: [multi.providers[0], codex, agy] }));
  cli.on((argv) => argv.includes("usage"), () => {
    advance(15_000);
    return okReply({ status: "ok" });
  });
  const results = await service.refresh();
  assert.deepEqual(results.map((r) => r.provider), ["claude", "codex", "agy", null]);
  assert.deepEqual(refreshRpc.output.parse(results), results);
});
test("refresh-all cuts the line about long account names to what the RPC contract allows", async () => {
  const { cli, service } = scripted();
  const codex = { ...status.providers[0], provider: "codex", accounts: [idB, idC, idD].map((id, i) => acc(id, `${i}${"x".repeat(200)}`)) };
  cli.on(["status"], okReply({ ...status, providers: [codex] }));
  cli.on((argv) => argv.includes("usage"), okReply({ status: "needs-renewal" }));
  refreshRpc.output.parse(await service.refresh());
});
