import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { MemorySaver } from "@langchain/langgraph-checkpoint";
import { IdentityError } from "../../cursor/identity.js";
import { AccessStore, MAX_SESSIONS_PER_CALLER, accessStorePath } from "../api/access.js";
import { createApp, identifyRequest } from "../api/app.js";
import { compileCoachGraph } from "../graph/build.js";
import { SessionService } from "../graph/session.js";
import { loadSpecWithHash } from "../graph/spec/load.js";

function appFor(identify?: (request: Request) => Promise<string>) {
  const checkpointer = new MemorySaver();
  const access = new AccessStore();
  const service = new SessionService(compileCoachGraph({ checkpointer }), checkpointer);
  const app = createApp({ service, access, ...(identify ? { identify } : {}) });
  return { app, access };
}

function asUser(sub: string): (request: Request) => Promise<string> {
  return async (request) => request.headers.get("x-test-caller") ?? sub;
}

describe("api", { concurrency: false }, () => {
  test("health_and_spec_version", async () => {
    const checkpointer = new MemorySaver();
    const app = createApp({ service: new SessionService(compileCoachGraph({ checkpointer }), checkpointer) });
    const health = await app.request("/health");
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });
    const spec = await app.request("/graph/spec");
    assert.equal(spec.status, 200);
    const body = (await spec.json()) as { version: string; sha256: string; fixture_id: string };
    const loaded = loadSpecWithHash();
    assert.equal(body.version, "2.0.1");
    assert.equal(body.sha256, loaded.sha256);
    assert.equal(body.fixture_id, "GRAPH-SPEC-coach-graph@2.0.1");
  });

  test("missing_signed_in_viewer_is_rejected", async () => {
    const previous = process.env.CURSOR_APP_ID;
    process.env.CURSOR_APP_ID = "app_test";
    const pending = identifyRequest(new Request("http://127.0.0.1/sessions"));
    if (previous === undefined) delete process.env.CURSOR_APP_ID;
    else process.env.CURSOR_APP_ID = previous;
    await assert.rejects(pending, (error: unknown) => error instanceof IdentityError && error.status === 401);
  });

  test("another_caller_cannot_read_or_reset_a_session", async () => {
    const { app } = appFor(asUser("owner-a"));
    const created = await app.request("/sessions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-caller": "owner-a" },
      body: JSON.stringify({ scenario_id: "SCN-0001", session_id: "owned-session" }),
    });
    assert.equal(created.status, 200);
    const first = (await created.json()) as { state: { cost_usd_session: number } };
    assert.ok(first.state.cost_usd_session > 0);

    const again = await app.request("/sessions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-caller": "owner-a" },
      body: JSON.stringify({ scenario_id: "SCN-0001", session_id: "owned-session" }),
    });
    assert.equal(again.status, 409);

    const intruder = await app.request("/sessions/owned-session/logs", { headers: { "x-test-caller": "owner-b" } });
    assert.equal(intruder.status, 404);
    const history = await app.request("/sessions/owned-session/checkpoints", { headers: { "x-test-caller": "owner-b" } });
    assert.equal(history.status, 404);
    const ownHistory = await app.request("/sessions/owned-session/checkpoints", { headers: { "x-test-caller": "owner-a" } });
    assert.equal(ownHistory.status, 200);
    const rows = (await ownHistory.json()) as Array<{ state: { cost_usd_session: number } | null }>;
    const spent = rows.map((row) => row.state?.cost_usd_session ?? 0);
    assert.equal(Math.max(...spent), first.state.cost_usd_session);
  });

  test("spend_cannot_be_lowered_and_a_full_budget_blocks_new_sessions", () => {
    const dir = mkdtempSync(join(tmpdir(), "lumina-access-"));
    const store = new AccessStore(join(dir, "store.json"), 1);
    store.claimSession("owner-a", "s1");
    store.account("s1", 0.4);
    store.account("s1", 0.1);
    assert.equal(store.spentUsd(), 0.4);
    const reloaded = new AccessStore(join(dir, "store.json"), 1);
    assert.equal(reloaded.ownerOf("s1"), "owner-a");
    assert.equal(reloaded.spentUsd(), 0.4);
    reloaded.account("s1", 0.4);
    reloaded.account("s1", 0.5);
    reloaded.assertCanSpend();
    reloaded.account("s1", 1);
    assert.throws(() => reloaded.assertCanSpend(), (error: unknown) => (error as { status?: number }).status === 429);
    const held = new AccessStore();
    held.noteLiability("open-session", 1);
    assert.throws(() => held.assertCanSpend(), (error: unknown) => (error as { status?: number }).status === 429);
    held.noteLiability("open-session", 0);
    held.account("open-session", 0.25);
    assert.equal(held.availableUsd(), 0.75);
    const previousStore = process.env.ACCESS_STORE_PATH;
    const previousSqlite = process.env.SQLITE_PATH;
    delete process.env.ACCESS_STORE_PATH;
    process.env.SQLITE_PATH = "/tmp/lumina-a.sqlite";
    assert.equal(accessStorePath(), "/tmp/lumina-a.sqlite.access.json");
    process.env.SQLITE_PATH = "/tmp/lumina-b.sqlite";
    assert.equal(accessStorePath(), "/tmp/lumina-b.sqlite.access.json");
    if (previousSqlite === undefined) delete process.env.SQLITE_PATH;
    else process.env.SQLITE_PATH = previousSqlite;
    if (previousStore === undefined) delete process.env.ACCESS_STORE_PATH;
    else process.env.ACCESS_STORE_PATH = previousStore;
    const capped = new AccessStore();
    for (let i = 0; i < MAX_SESSIONS_PER_CALLER; i += 1) capped.claimSession("owner-a", `s-${i}`);
    assert.throws(() => capped.claimSession("owner-a", "overflow"), (error: unknown) => (error as { status?: number }).status === 429);
  });
});