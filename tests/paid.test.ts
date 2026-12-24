import test from "node:test";
import assert from "node:assert/strict";
import { paidUsable } from "../shared/paid.js";

test("the shared paid rule judges the values only; freshness stays with its callers", () => {
  const old = { fetchedAt: 0, stale: true };
  assert.equal(paidUsable({ ...old, kind: "credits", hasCredits: true, balance: "1.5e2" }), true);
  assert.equal(paidUsable({ ...old, kind: "credits", unlimited: true }), true);
  assert.equal(paidUsable({ ...old, kind: "credits", unlimited: true, balance: "0" }), false);
  assert.equal(paidUsable({ ...old, kind: "credits", balance: "5" }), false);
  assert.equal(paidUsable({ ...old, kind: "extraUsage", enabled: true, monthlyLimit: 10, usedCredits: 9 }), true);
  assert.equal(paidUsable({ ...old, kind: "extraUsage", enabled: true, monthlyLimit: 10, usedCredits: 10 }), false);
});
