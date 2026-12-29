import { DatabaseSync } from "node:sqlite";
import type { Repo } from "./github.ts";
import type { CronLine } from "./schedule.ts";

export type GuardSettings = {
  graceMinutes: number;
  /** What to do when GitHub's own run turns up after ours. */
  lateRun: "allow" | "cancel";
  inputs: Record<string, string>;
};

export type Guard = GuardSettings & {
  workflowId: number;
  repo: Repo;
  path: string;
  name: string;
  defaultBranch: string;
  crons: CronLine[];
  /** Slots before this time are not ours to run. */
  activeFrom: Date;
  /** Why the guard cannot work right now, or null when it can. */
  problem: string | null;
};

/**
 * One row per slot we have decided on.
 *   github      GitHub's own run arrived within the grace period
 *   dispatching we claimed the slot and are starting a run, outcome not known yet
 *   rescued     our run was created
 *   failed      no run was started, see error
 */
export type SlotRow = {
  workflowId: number;
  slotAt: Date;
  state: "github" | "dispatching" | "rescued" | "failed";
  /** The next due time when we decided. A later run belongs to that slot, not to this one. */
  nextSlotAt: Date;
  decidedAt: Date;
  runId: number | null;
  runUrl: string | null;
  runAt: Date | null;
  conclusion: string | null;
  lateRunId: number | null;
  lateRunAt: Date | null;
  error: string | null;
};

type Row = Record<string, string | number | bigint | null | Uint8Array>;

export class Store {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS guards (
        workflow_id INTEGER PRIMARY KEY, repo TEXT NOT NULL, path TEXT NOT NULL, name TEXT NOT NULL,
        default_branch TEXT NOT NULL, crons TEXT NOT NULL, grace_minutes INTEGER NOT NULL,
        late_run TEXT NOT NULL CHECK (late_run IN ('allow', 'cancel')), inputs TEXT NOT NULL,
        active_from INTEGER NOT NULL, problem TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS slots (
        workflow_id INTEGER NOT NULL REFERENCES guards ON DELETE CASCADE, slot_at INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('github', 'dispatching', 'rescued', 'failed')),
        next_slot_at INTEGER NOT NULL, decided_at INTEGER NOT NULL,
        run_id INTEGER, run_url TEXT, run_at INTEGER, conclusion TEXT, late_run_id INTEGER, late_run_at INTEGER, error TEXT,
        PRIMARY KEY (workflow_id, slot_at)
      ) STRICT;
    `);
  }

  listGuards(): Guard[] {
    return this.#db.prepare("SELECT * FROM guards ORDER BY repo, path").all().map((row) => toGuard(row as Row));
  }

  getGuard(workflowId: number): Guard | null {
    const row = this.#db.prepare("SELECT * FROM guards WHERE workflow_id = ?").get(workflowId);
    return row ? toGuard(row as Row) : null;
  }

  /** Adds the guard, or replaces the stored version of it. */
  saveGuard(guard: Guard): void {
    this.#db.prepare(`
      INSERT INTO guards VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workflow_id) DO UPDATE SET repo = excluded.repo, path = excluded.path, name = excluded.name,
        default_branch = excluded.default_branch, crons = excluded.crons, grace_minutes = excluded.grace_minutes,
        late_run = excluded.late_run, inputs = excluded.inputs, active_from = excluded.active_from, problem = excluded.problem
    `).run(guard.workflowId, guard.repo, guard.path, guard.name, guard.defaultBranch, JSON.stringify(guard.crons),
      guard.graceMinutes, guard.lateRun, JSON.stringify(guard.inputs), guard.activeFrom.getTime(), guard.problem);
  }

  removeGuard(workflowId: number): void {
    this.#db.prepare("DELETE FROM guards WHERE workflow_id = ?").run(workflowId);
  }

  /** Records a decision for a slot. Returns false when the slot already has one, so only one caller can act on it. */
  claimSlot(row: SlotRow): boolean {
    return this.#db.prepare(`
      INSERT INTO slots (workflow_id, slot_at, next_slot_at, state, decided_at, run_id, run_url, run_at, conclusion, late_run_id, late_run_at, error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
    `).run(row.workflowId, row.slotAt.getTime(), row.nextSlotAt.getTime(), ...mutableColumns(row)).changes === 1;
  }

  updateSlot(row: SlotRow): void {
    this.#db.prepare(`
      UPDATE slots SET state = ?, decided_at = ?, run_id = ?, run_url = ?, run_at = ?, conclusion = ?, late_run_id = ?, late_run_at = ?, error = ?
      WHERE workflow_id = ? AND slot_at = ?
    `).run(...mutableColumns(row), row.workflowId, row.slotAt.getTime());
  }

  /** Whether a run is already recorded for any slot. */
  hasRun(workflowId: number, runId: number): boolean {
    return this.#db.prepare("SELECT 1 FROM slots WHERE workflow_id = ? AND (run_id = ? OR late_run_id = ?)").get(workflowId, runId, runId) !== undefined;
  }

  getSlot(workflowId: number, slotAt: Date): SlotRow | null {
    const row = this.#db.prepare("SELECT * FROM slots WHERE workflow_id = ? AND slot_at = ?").get(workflowId, slotAt.getTime());
    return row ? toSlot(row as Row) : null;
  }

  /** Newest first. */
  listSlots(workflowId: number, limit: number): SlotRow[] {
    return this.#db.prepare("SELECT * FROM slots WHERE workflow_id = ? ORDER BY slot_at DESC LIMIT ?").all(workflowId, limit).map((row) => toSlot(row as Row));
  }

  close(): void {
    this.#db.close();
  }
}

function mutableColumns(row: SlotRow): (string | number | null)[] {
  return [row.state, row.decidedAt.getTime(), row.runId, row.runUrl, row.runAt?.getTime() ?? null, row.conclusion, row.lateRunId, row.lateRunAt?.getTime() ?? null, row.error];
}

function toGuard(row: Row): Guard {
  return {
    workflowId: Number(row["workflow_id"]),
    repo: row["repo"] as Repo,
    path: String(row["path"]),
    name: String(row["name"]),
    defaultBranch: String(row["default_branch"]),
    crons: JSON.parse(String(row["crons"])) as CronLine[],
    graceMinutes: Number(row["grace_minutes"]),
    lateRun: row["late_run"] as Guard["lateRun"],
    inputs: JSON.parse(String(row["inputs"])) as Record<string, string>,
    activeFrom: new Date(Number(row["active_from"])),
    problem: row["problem"] as string | null,
  };
}

function toSlot(row: Row): SlotRow {
  const date = (value: Row[string] | undefined) => (value == null ? null : new Date(Number(value)));
  const id = (value: Row[string] | undefined) => (value == null ? null : Number(value));
  return {
    workflowId: Number(row["workflow_id"]),
    slotAt: new Date(Number(row["slot_at"])),
    state: row["state"] as SlotRow["state"],
    nextSlotAt: new Date(Number(row["next_slot_at"])),
    decidedAt: new Date(Number(row["decided_at"])),
    runId: id(row["run_id"]),
    runUrl: row["run_url"] as string | null,
    runAt: date(row["run_at"]),
    conclusion: row["conclusion"] as string | null,
    lateRunId: id(row["late_run_id"]),
    lateRunAt: date(row["late_run_at"]),
    error: row["error"] as string | null,
  };
}
