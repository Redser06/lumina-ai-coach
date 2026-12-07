import { randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import { requireIdentity } from "../../cursor/identity.js";
import { loadScenario, stateFromScenario } from "../evals/scenarios.js";
import { assertHitlDecision } from "../graph/hitl.js";
import { SessionService } from "../graph/session.js";
import { loadSpecWithHash } from "../graph/spec/load.js";
import { logsForSession } from "../telemetry/node_log.js";
import { createCheckpointer } from "../checkpoint/index.js";
import { AccessStore, HttpError } from "./access.js";

export interface AppOptions {
  service?: SessionService;
  access?: AccessStore;
  /** Test double. Production uses the signed-in viewer and ignores request bodies for identity. */
  identify?: (request: Request) => Promise<string>;
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/;

function statusOf(error: unknown): number {
  const status = (error as { status?: number }).status;
  if (status === 401 || status === 403 || status === 404 || status === 409 || status === 429) return status;
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("not found") || message.includes("checkpoint not found")) return 404;
  return 400;
}

export async function identifyRequest(request: Request): Promise<string> {
  const identity = await requireIdentity(request, { onFailure: "throw" });
  return identity.sub;
}

function sessionIdFrom(raw: unknown): string {
  if (raw === undefined || raw === null || raw === "") return randomUUID();
  if (typeof raw !== "string" || !SESSION_ID.test(raw)) throw new HttpError(400, "session_id is invalid");
  return raw;
}

function send(c: Context, body: unknown, status = 200) {
  c.header("cache-control", "private, no-store");
  return c.json(body, status as 200);
}

export function createApp(options: AppOptions = {}): Hono {
  const service = options.service ?? new SessionService(undefined, createCheckpointer());
  const access = options.access ?? new AccessStore();
  const identify = options.identify ?? identifyRequest;
  const app = new Hono();
  let chain: Promise<void> = Promise.resolve();

  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  app.onError((error, c) => {
    c.header("cache-control", "private, no-store");
    return c.json({ error: error instanceof Error ? error.message : String(error) }, statusOf(error) as 400);
  });

  app.get("/health", (c) => c.json({ ok: true }));

  app.get("/graph/spec", (c) => {
    const { spec, sha256 } = loadSpecWithHash();
    return c.json({
      fixture_id: `GRAPH-SPEC-${spec.spec_id}@${spec.version}`,
      spec_id: spec.spec_id,
      version: spec.version,
      sha256,
      nodes: spec.nodes.map((node) => node.id),
      edges: spec.edges.map((edge) => edge.id),
    });
  });

  const caller = async (c: Context): Promise<string> => identify(c.req.raw);

  const settle = async (sessionId: string) => {
    const snap = await service.readSnap(sessionId);
    if (!snap.learner) {
      access.noteLiability(sessionId, 0);
      return;
    }
    access.account(sessionId, snap.learner.cost_usd_session);
    const open = snap.next.length > 0 && !snap.learner.session_complete;
    const remaining = open ? Math.max(0, snap.learner.cost_budget_usd - snap.learner.cost_usd_session) : 0;
    access.noteLiability(sessionId, remaining);
  };

  app.post("/sessions", async (c) => {
    const owner = await caller(c);
    const body = (await c.req.json()) as { scenario_id?: string; session_id?: string };
    if (!body.scenario_id) return send(c, { error: "scenario_id is required" }, 400);
    const scenario = loadScenario(body.scenario_id);
    const sessionId = sessionIdFrom(body.session_id);
    const result = await exclusive(async () => {
      access.assertCanSpend();
      const existing = await service.readSnap(sessionId);
      const known = access.ownerOf(sessionId);
      if (known && known !== owner) throw new HttpError(404, "session not found");
      if (existing.learner || known === owner) throw new HttpError(409, "session already exists");
      const room = access.availableUsd();
      if (room <= 0) throw new HttpError(429, "operator budget exhausted");
      access.claimSession(owner, sessionId);
      const drafted = stateFromScenario(scenario, sessionId);
      const state = { ...drafted, cost_budget_usd: Math.min(drafted.cost_budget_usd, room) };
      access.noteLiability(sessionId, state.cost_budget_usd);
      try {
        return await service.run(state, scenario.hitl ?? [], sessionId);
      } finally {
        await settle(sessionId);
      }
    });
    return send(c, result);
  });

  app.post("/sessions/:id/step", async (c) => {
    const owner = await caller(c);
    const id = c.req.param("id");
    const result = await exclusive(async () => {
      access.requireOwner(owner, id);
      if (access.availableUsd(id) < 0) throw new HttpError(429, "operator budget exhausted");
      try {
        return await service.step(id);
      } finally {
        await settle(id);
      }
    });
    return send(c, result);
  });

  app.get("/sessions/:id/checkpoints", async (c) => {
    const owner = await caller(c);
    const id = c.req.param("id");
    access.requireOwner(owner, id);
    return send(c, await service.history(id));
  });

  app.post("/sessions/:id/resume", async (c) => {
    const owner = await caller(c);
    const id = c.req.param("id");
    const body = await readJson(c);
    const decisions = Array.isArray(body.decisions) ? body.decisions.map((item) => assertHitlDecision(item)) : [];
    const result = await exclusive(async () => {
      access.requireOwner(owner, id);
      if (access.availableUsd(id) < 0) throw new HttpError(429, "operator budget exhausted");
      try {
        return await service.resume(id, decisions);
      } finally {
        await settle(id);
      }
    });
    return send(c, result);
  });

  app.post("/sessions/:id/replay", async (c) => {
    const owner = await caller(c);
    const id = c.req.param("id");
    const body = await readJson(c);
    if (typeof body.from !== "string" || body.from.length === 0) return send(c, { error: "from is required" }, 400);
    const decisions = Array.isArray(body.decisions) ? body.decisions.map((item) => assertHitlDecision(item)) : [];
    const result = await exclusive(async () => {
      access.requireOwner(owner, id);
      access.assertChildRoom(owner, "replay");
      access.assertCanSpend();
      const origin = await service.readSnap(id, body.from as string);
      const inherited = origin.learner?.cost_usd_session ?? 0;
      const replay = await service.replay(id, body.from as string, decisions);
      access.registerChild(owner, replay.replay_thread_id, "replay", inherited);
      await settle(replay.replay_thread_id);
      return replay;
    });
    return send(c, result);
  });

  app.post("/sessions/:id/fork", async (c) => {
    const owner = await caller(c);
    const id = c.req.param("id");
    const body = await readJson(c);
    if (typeof body.from !== "string" || body.from.length === 0) return send(c, { error: "from is required" }, 400);
    const patch = body.patch && typeof body.patch === "object" && !Array.isArray(body.patch) ? body.patch : {};
    const result = await exclusive(async () => {
      access.requireOwner(owner, id);
      access.assertChildRoom(owner, "fork");
      access.assertCanSpend();
      const origin = await service.readSnap(id, body.from as string);
      const inherited = origin.learner?.cost_usd_session ?? 0;
      const room = access.availableUsd();
      const cap = origin.learner?.cost_budget_usd ?? 0;
      const maxCost = Math.min(cap, inherited + room);
      if (!(room > 0) || maxCost <= inherited) throw new HttpError(429, "operator budget exhausted");
      access.noteLiability(`${id}:fork-hold`, maxCost - inherited);
      try {
        const fork = await service.fork(id, body.from as string, patch as Record<string, unknown>, [], maxCost);
        access.registerChild(owner, fork.session_id, "fork", inherited);
        access.noteLiability(`${id}:fork-hold`, 0);
        await settle(fork.session_id);
        return fork;
      } catch (error) {
        access.noteLiability(`${id}:fork-hold`, 0);
        throw error;
      }
    });
    return send(c, result);
  });

  app.post("/sessions/:id/hitl", async (c) => {
    const owner = await caller(c);
    const id = c.req.param("id");
    const decision = assertHitlDecision(await c.req.json());
    const result = await exclusive(async () => {
      access.requireOwner(owner, id);
      if (access.availableUsd(id) < 0) throw new HttpError(429, "operator budget exhausted");
      try {
        return await service.hitl(id, decision);
      } finally {
        await settle(id);
      }
    });
    return send(c, result);
  });

  app.get("/sessions/:id/logs", async (c) => {
    const owner = await caller(c);
    const id = c.req.param("id");
    access.requireOwner(owner, id);
    return send(c, { session_id: id, logs: logsForSession(id) });
  });

  return app;
}

async function readJson(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> {
  try {
    const value = await c.req.json();
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    return {};
  }
  return {};
}
