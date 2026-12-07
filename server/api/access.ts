import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { MAX_COST_BUDGET_USD } from "../graph/limits.js";

/** Creates per caller. Forks and replays have their own ceilings. */
export const MAX_SESSIONS_PER_CALLER = 8;
export const MAX_FORKS_PER_CALLER = 4;
export const MAX_REPLAYS_PER_CALLER = 4;
/** Operator ceiling. Matches the per-session cap and cannot be raised from the environment. */
export const HARD_OPERATOR_BUDGET_USD = MAX_COST_BUDGET_USD;

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

export function operatorBudgetUsd(): number {
  const raw = process.env.OPERATOR_BUDGET_USD;
  if (raw === undefined || raw === "") return HARD_OPERATOR_BUDGET_USD;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0 || value > HARD_OPERATOR_BUDGET_USD) {
    throw new HttpError(500, `operator budget is outside (0, ${HARD_OPERATOR_BUDGET_USD}]`);
  }
  return value;
}

interface Snapshot {
  owners: Record<string, string>;
  sessions: Record<string, number>;
  forks: Record<string, number>;
  replays: Record<string, number>;
  /** High-water spend per session. Never moves down, so a reset cannot erase a charge. */
  spentBySession: Record<string, number>;
  operatorSpentUsd: number;
  /** Unused budget still available to sessions that have not finished. */
  openLiability: Record<string, number>;
}

function emptySnapshot(): Snapshot {
  return { owners: {}, sessions: {}, forks: {}, replays: {}, spentBySession: {}, operatorSpentUsd: 0, openLiability: {} };
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/**
 * Who owns each session, how many runs they have started, and operator spend.
 * Spend only increases. A file-backed store survives a process restart so a
 * crashed session can resume without letting a new process zero the ledger.
 */
export class AccessStore {
  private data: Snapshot;
  readonly budgetUsd: number;

  constructor(private readonly file: string | null = null, budgetUsd = operatorBudgetUsd()) {
    this.budgetUsd = budgetUsd;
    this.data = file ? this.read() : emptySnapshot();
  }

  ownerOf(sessionId: string): string | undefined {
    return this.data.owners[sessionId];
  }

  spentUsd(): number {
    return this.data.operatorSpentUsd;
  }

  assertCanSpend(): void {
    if (this.availableUsd() <= 0) throw new HttpError(429, "operator budget exhausted");
  }

  /** Dollars a new run may spend without crossing the operator cap or another open session's hold. */
  availableUsd(exceptSession?: string): number {
    let held = 0;
    for (const [id, value] of Object.entries(this.data.openLiability)) {
      if (id === exceptSession) continue;
      held += value;
    }
    return roundUsd(this.budgetUsd - this.data.operatorSpentUsd - held);
  }

  noteLiability(sessionId: string, remainingUsd: number): void {
    if (!Number.isFinite(remainingUsd) || remainingUsd <= 0) delete this.data.openLiability[sessionId];
    else this.data.openLiability[sessionId] = remainingUsd;
    this.persist();
  }

  claimSession(owner: string, sessionId: string): void {
    const current = this.data.owners[sessionId];
    if (current === owner) throw new HttpError(409, "session already exists");
    if (current) throw new HttpError(404, "session not found");
    const used = this.data.sessions[owner] ?? 0;
    if (used >= MAX_SESSIONS_PER_CALLER) throw new HttpError(429, "session limit reached");
    this.data.owners[sessionId] = owner;
    this.data.sessions[owner] = used + 1;
    this.persist();
  }

  requireOwner(owner: string, sessionId: string): void {
    if (this.data.owners[sessionId] !== owner) throw new HttpError(404, "session not found");
  }

  assertChildRoom(owner: string, kind: "fork" | "replay"): void {
    const used = (kind === "fork" ? this.data.forks[owner] : this.data.replays[owner]) ?? 0;
    const cap = kind === "fork" ? MAX_FORKS_PER_CALLER : MAX_REPLAYS_PER_CALLER;
    if (used >= cap) throw new HttpError(429, `${kind} limit reached`);
  }

  registerChild(owner: string, sessionId: string, kind: "fork" | "replay", inheritedSpendUsd: number): void {
    this.assertChildRoom(owner, kind);
    const current = this.data.owners[sessionId];
    if (current && current !== owner) throw new HttpError(404, "session not found");
    if (kind === "fork") this.data.forks[owner] = (this.data.forks[owner] ?? 0) + 1;
    else this.data.replays[owner] = (this.data.replays[owner] ?? 0) + 1;
    this.data.owners[sessionId] = owner;
    this.seedSpend(sessionId, inheritedSpendUsd);
    this.persist();
  }

  /** Remember spend a child inherited so it is not charged to the operator twice. */
  seedSpend(sessionId: string, spentUsd: number): void {
    if (!Number.isFinite(spentUsd) || spentUsd < 0) return;
    const prev = this.data.spentBySession[sessionId] ?? 0;
    if (spentUsd <= prev) return;
    this.data.spentBySession[sessionId] = spentUsd;
  }

  /** Add only the increase over this session's high-water mark. */
  account(sessionId: string, spentUsd: number): void {
    if (!Number.isFinite(spentUsd) || spentUsd < 0) return;
    const prev = this.data.spentBySession[sessionId] ?? 0;
    if (spentUsd <= prev) return;
    this.data.operatorSpentUsd = roundUsd(this.data.operatorSpentUsd + (spentUsd - prev));
    this.data.spentBySession[sessionId] = spentUsd;
    this.persist();
  }

  private read(): Snapshot {
    try {
      const parsed = JSON.parse(readFileSync(this.file!, "utf8")) as Partial<Snapshot>;
      const base = emptySnapshot();
      return {
        owners: parsed.owners ?? base.owners,
        sessions: parsed.sessions ?? base.sessions,
        forks: parsed.forks ?? base.forks,
        replays: parsed.replays ?? base.replays,
        spentBySession: parsed.spentBySession ?? base.spentBySession,
        operatorSpentUsd: typeof parsed.operatorSpentUsd === "number" ? parsed.operatorSpentUsd : 0,
        openLiability: parsed.openLiability ?? base.openLiability,
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return emptySnapshot();
      throw error;
    }
  }

  private persist(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const next = `${this.file}.tmp`;
    writeFileSync(next, `${JSON.stringify(this.data)}\n`);
    renameSync(next, this.file);
  }
}

export function accessStorePath(): string {
  if (process.env.ACCESS_STORE_PATH) return process.env.ACCESS_STORE_PATH;
  const sqlite = process.env.SQLITE_PATH;
  if (sqlite && sqlite !== ":memory:") return `${sqlite}.access.json`;
  return ".data/access-store.json";
}
