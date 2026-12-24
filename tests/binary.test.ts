import test from "node:test";
import assert from "node:assert/strict";
import { hostSettings } from "../shared/contracts.js";
import {
  resolveBinary,
  verifySignature,
  codeRequirement,
  type BinarySystem,
} from "../server/binary.js";
import { SubBatonService } from "../server/service.js";
import { status } from "./fixtures.js";
const root = {
  uid: 0,
  mode: 0o755,
  kind: "directory" as const,
  executable: false,
};
function fixture() {
  const values = new Map<
    string,
    {
      uid: number;
      mode: number;
      kind: "directory" | "file";
      executable: boolean;
    }
  >([
    ["/", { ...root }],
    ["/Users", { ...root }],
    ["/Users/Shared", { ...root, mode: 0o1777 }],
    ["/Users/Shared/subbaton", { ...root, uid: 501 }],
    [
      "/Users/Shared/subbaton/subbaton",
      { uid: 501, mode: 0o755, kind: "file", executable: true },
    ],
    ["/safe", { ...root }],
    ["/safe/subbaton", { uid: 0, mode: 0o755, kind: "file", executable: true }],
  ]);
  let signature = true;
  const signed: string[] = [];
  const system: BinarySystem = {
    uid: 501,
    home: () => "/example/home",
    path: "/safe",
    async realpath(p) {
      if (!values.has(p))
        throw Object.assign(new Error("secret path"), { code: "ENOENT" });
      return p;
    },
    async stat(p) {
      const value = values.get(p);
      if (!value) throw new Error("missing");
      return value;
    },
    async verify(p) {
      signed.push(p);
      return signature;
    },
  };
  return {
    system,
    values,
    signed,
    badSignature() {
      signature = false;
    },
  };
}
test("M2 permits only trusted ownership permissions and Developer ID signature", async () => {
  const f = fixture();
  assert.equal(
    await resolveBinary("/Users/Shared/subbaton/subbaton", false, f.system),
    "/Users/Shared/subbaton/subbaton",
  );
  assert.equal(f.signed.length, 1);
  for (const path of [
    "/Users/Shared/subbaton/subbaton",
    "/Users/Shared/subbaton",
    "/Users",
    "/",
  ])
    for (const change of [{ uid: 502 }, { mode: 0o777 }]) {
      const f = fixture();
      Object.assign(f.values.get(path)!, change);
      await assert.rejects(
        resolveBinary("/Users/Shared/subbaton/subbaton", false, f.system),
      );
      assert.equal(f.signed.length, 0);
    }
  const bad = fixture();
  bad.badSignature();
  await assert.rejects(resolveBinary("/safe/subbaton", false, bad.system));
});
test("M2 never falls back to PATH without opt-in; PATH entries receive the same checks", async () => {
  assert.equal(hostSettings.schema.parse({}).allowPathLookup, false);
  const f = fixture();
  f.values.delete("/Users/Shared/subbaton/subbaton");
  await assert.rejects(
    resolveBinary("/Users/Shared/subbaton/subbaton", false, f.system),
  );
  assert.equal(
    await resolveBinary(hostSettings.schema.parse({}).binaryPath, true, f.system),
    "/safe/subbaton",
  );
  await assert.rejects(resolveBinary("subbaton", false, f.system));
  assert.equal(
    await resolveBinary("subbaton", true, f.system),
    "/safe/subbaton",
  );
  for (const path of ["./subbaton", "bin/subbaton", "bad\npath"])
    await assert.rejects(resolveBinary(path, true, f.system));
  f.values.get("/safe")!.mode = 0o777;
  await assert.rejects(resolveBinary("subbaton", true, f.system));
});
test("M2 shared sticky exception is root-owned and never a direct binary parent", async () => {
  const f = fixture();
  f.values.set("/Users/Shared/binary", {
    uid: 501,
    mode: 0o755,
    kind: "file",
    executable: true,
  });
  await assert.rejects(resolveBinary("/Users/Shared/binary", false, f.system));
  f.values.get("/Users/Shared")!.uid = 502;
  await assert.rejects(
    resolveBinary("/Users/Shared/subbaton/subbaton", false, f.system),
  );
});
test("M2 verifies the canonical target, Developer ID chain, team and identifier via argv", async () => {
  const f = fixture();
  f.system.realpath = async () => "/safe/subbaton";
  assert.equal(await resolveBinary("/link", false, f.system), "/safe/subbaton");
  assert.deepEqual(f.signed, ["/safe/subbaton"]);
  const calls: unknown[] = [];
  assert.equal(
    await verifySignature("/safe/subbaton", {
      async run(binary, argv, timeout) {
        calls.push({ binary, argv, timeout });
        return { code: 0, stdout: "" };
      },
    }),
    true,
  );
  assert.deepEqual(calls, [
    {
      binary: "/usr/bin/codesign",
      argv: ["--verify", "--strict", "-R", codeRequirement, "/safe/subbaton"],
      timeout: 5000,
    },
  ]);
  assert.match(codeRequirement, /5W98EXLE44/);
  assert.match(codeRequirement, /dk\.kastruppro\.subbaton/);
  assert.match(codeRequirement, /1\.2\.840\.113635\.100\.6\.1\.13/);
});
test("M2 custom missing path never falls back and non-executable files refuse", async () => {
  const f = fixture();
  await assert.rejects(resolveBinary("/missing/custom", true, f.system));
  assert.equal(f.signed.length, 0);
  f.values.get("/safe/subbaton")!.executable = false;
  await assert.rejects(resolveBinary("/safe/subbaton", false, f.system));
  assert.equal(f.signed.length, 0);
});

test("default resolves from temporary daemon homes while saved custom paths stay unchanged", async () => {
  const previous = process.env.HOME;
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { defaultBinary } = await import("../shared/defaults.js");
  const home = await mkdtemp(join(tmpdir(), "subbaton-home-"));
  try {
    process.env.HOME = "/spoofed-home";
    const f = fixture();
    f.system.home = () => home;
    const seen: string[] = [];
    f.system.realpath = async (path) => { seen.push(path); return "/safe/subbaton"; };
    await resolveBinary(defaultBinary, false, f.system);
    assert.deepEqual(seen, [join(home, "Library/Application Support/SubBaton/bin/subbaton")]);
    seen.length = 0;
    await resolveBinary("/Users/Shared/subbaton/subbaton", false, f.system);
    assert.deepEqual(seen, ["/Users/Shared/subbaton/subbaton"]);
  } finally {
    if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test("host v2 migrates exactly the saved old default and preserves custom settings", async () => {
  assert.equal(hostSettings.version, 2);
  const saved = { binaryPath: "/Users/Shared/subbaton/subbaton", allowPathLookup: true };
  const migrated = await hostSettings.migrate!(saved, 1);
  assert.deepEqual(migrated, { ...saved, binaryPath: hostSettings.schema.parse({}).binaryPath });
  const custom = { ...saved, binaryPath: "/custom/subbaton" };
  assert.deepEqual(await hostSettings.migrate!(custom, 1), custom);
});

test("a signature check with no answer is not a wrong signature, and still refuses the binary", async () => {
  const answer = (code: number) => verifySignature("/safe/subbaton", { run: async () => ({ code, stdout: "" }) });
  assert.equal(await answer(1), false);
  assert.equal(await answer(3), false);
  assert.equal(await answer(-2), null, "timed out or killed");
  assert.equal(await answer(-1), null, "did not start");
  assert.equal(await verifySignature("/safe/subbaton", { run: async () => Promise.reject(new Error("x")) }), null);
  const f = fixture();
  f.system.verify = async () => null;
  await assert.rejects(resolveBinary("/safe/subbaton", false, f.system), { reason: "busy" });
  f.system.verify = async () => false;
  await assert.rejects(resolveBinary("/safe/subbaton", false, f.system), { reason: "signature" });
});
test("no answer from the signature check runs no CLI and is retried like any other busy", async () => {
  const f = fixture();
  const argvs: string[][] = [];
  const service = new SubBatonService(
    {
      async run(_binary, argv) {
        argvs.push(argv);
        return { code: 0, stdout: JSON.stringify({ schemaVersion: 1, ok: true, result: { ...status, providers: [{ ...status.providers[0], provider: "codex" }] } }) };
      },
    },
    () => resolveBinary("/safe/subbaton", false, f.system),
  );
  assert.equal((await service.status()).ok, true);
  const target = status.providers[0]!.accounts[0]!.id;
  argvs.length = 0;
  f.system.verify = async () => null;
  assert.equal((await service.handoffSwitch("codex", target, {})).kind, "busy");
  assert.equal((await service.agyAutoRunOnce([11])).kind, "busy");
  assert.equal((await service.codexAutoRunOnceObserved(target)).reason, "busy");
  assert.equal(await service.codexDaemonRestart(), "busy");
  assert.equal(await service.codexDaemonPending(), "busy");
  assert.equal(await service.activeAccount("codex"), null);
  assert.deepEqual(argvs, []);
  f.badSignature();
  f.system.verify = async () => false;
  assert.equal((await service.handoffSwitch("codex", target, {})).kind, "refused");
  assert.deepEqual(argvs, []);
});
