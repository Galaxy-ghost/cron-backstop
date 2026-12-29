import { StatusError } from "./github.ts";
import type { GitHub, Repo, Workflow } from "./github.ts";
import { latestSlot, nextSlot, parseWorkflow, shortestGap } from "./schedule.ts";
import type { Run, WorkflowSpec } from "./schedule.ts";
import type { Guard, GuardSettings, SlotRow, Store } from "./store.ts";

export type Alert = (message: string) => Promise<void>;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** When GitHub's answer to a start request is lost, look this long for the run. It is never requested twice. */
const LOOK_FOR_LOST_RUN = 10 * MINUTE;
/** Runs are listed by creation time, so the last late run before the next slot can still be found just after it. */
const LATE_RUN_MARGIN = 5 * MINUTE;
/** Cancelling needs a quick look. Only recording the late run does not, so it costs fewer API calls. */
const LATE_RUN_CHECK_EVERY = { cancel: 0, allow: 10 * MINUTE };
const PARALLEL_GUARDS = 8;

export class Backstop {
  readonly #github: GitHub;
  readonly #store: Store;
  readonly #alert: Alert;
  readonly #lateRunCheckedAt = new Map<number, number>();

  constructor(github: GitHub, store: Store, alert: Alert) {
    this.#github = github;
    this.#store = store;
    this.#alert = alert;
  }

  async addGuard(repo: Repo, workflowId: number, settings: GuardSettings, now: Date): Promise<Guard> {
    const { defaultBranch, workflows } = await this.#github.listWorkflows(repo);
    const workflow = workflows.find((w) => w.id === workflowId);
    if (!workflow) throw new StatusError(404, `Workflow ${workflowId} is not on the default branch of ${repo}`);
    const blank: Guard = { ...settings, workflowId, repo, path: workflow.path, name: workflow.name, defaultBranch, crons: [], activeFrom: now, problem: null };
    const guard = refreshed({ ...(this.#store.getGuard(workflowId) ?? blank), ...settings }, workflow, defaultBranch, now);
    if (guard.problem) throw new StatusError(422, guard.problem);
    this.#store.saveGuard(guard);
    return guard;
  }

  /** Re-reads the workflow files, so the YAML in the repo stays the only place a schedule is defined. */
  async syncGuards(now: Date): Promise<void> {
    for (const repo of new Set(this.#store.listGuards().map((guard) => guard.repo))) {
      await this.#isolate(`reading ${repo}`, () => this.#syncRepo(repo, now));
    }
  }

  async #syncRepo(repo: Repo, now: Date): Promise<void> {
    const { defaultBranch, workflows } = await this.#github.listWorkflows(repo);
    for (const guard of this.#store.listGuards().filter((g) => g.repo === repo)) {
      const next = refreshed(guard, workflows.find((w) => w.id === guard.workflowId), defaultBranch, now);
      this.#store.saveGuard(next);
      if (next.problem && next.problem !== guard.problem) await this.#alert(`${label(guard)} is no longer covered. ${next.problem}`);
    }
  }

  async tick(now: Date): Promise<void> {
    const queue = this.#store.listGuards();
    await Promise.all(Array.from({ length: PARALLEL_GUARDS }, async () => {
      for (let guard = queue.shift(); guard; guard = queue.shift()) await this.#tickGuard(guard, now);
    }));
  }

  async #tickGuard(guard: Guard, now: Date): Promise<void> {
    for (const row of this.#store.listSlots(guard.workflowId, 20)) {
      await this.#isolate(`${label(guard)} ${time(row.slotAt)}`, () => this.#settle(guard, row, now));
    }
    if (!guard.problem) await this.#isolate(label(guard), () => this.#decideLatestSlot(guard, now));
  }

  async #decideLatestSlot(guard: Guard, now: Date): Promise<void> {
    const slotAt = overdueSlot(guard, now);
    if (!slotAt || this.#store.getSlot(guard.workflowId, slotAt)) return;
    const nextSlotAt = nextSlot(guard.crons, slotAt, new Date(slotAt.getTime() + 24 * HOUR));
    const undecided: SlotRow = {
      workflowId: guard.workflowId, slotAt, nextSlotAt, state: "dispatching", decidedAt: now,
      runId: null, runUrl: null, runAt: null, conclusion: null, lateRunId: null, lateRunAt: null, error: null,
    };

    const run = await this.#findRun(guard, slotAt);
    if (run) {
      this.#store.claimSlot({ ...undecided, ...adopted(run), state: "github" });
      return;
    }
    // The schedule may have been edited or switched off since the last sync. Starting a run is not undoable, so look again.
    await this.#syncRepo(guard.repo, now);
    const latest = this.#store.getGuard(guard.workflowId);
    if (!latest || latest.problem || overdueSlot(latest, now)?.getTime() !== slotAt.getTime()) return;
    // The claim is written before the request, so neither a crash nor a second process can start the same slot twice.
    if (!this.#store.claimSlot(undecided)) return;
    if (isStale(latest, undecided, now)) return this.#fail(latest, undecided, "Cron Backstop was not running at the time, and it is now too late to start it");
    await this.#dispatch(latest, undecided, now);
  }

  async #dispatch(guard: Guard, row: SlotRow, now: Date): Promise<void> {
    try {
      const { runId, url } = await this.#github.dispatch(guard.repo, guard.workflowId, guard.defaultBranch, guard.inputs);
      await this.#rescued(guard, { ...row, runId, runUrl: url, runAt: now });
    } catch (error) {
      if (isRejected(error)) await this.#fail(guard, row, `GitHub refused to start it: ${(error as Error).message}`);
      else throw error; // The run may exist. #settle looks for it.
    }
  }

  /** Finishes what an earlier tick left open for a slot. */
  async #settle(guard: Guard, row: SlotRow, now: Date): Promise<void> {
    if (row.state === "failed") return;
    if (row.state === "dispatching") {
      const run = await this.#findRun(guard, row.slotAt);
      if (run?.event === "schedule") this.#store.updateSlot({ ...row, ...adopted(run), state: "github" });
      else if (run) await this.#rescued(guard, { ...row, ...adopted(run) });
      else if (now.getTime() - row.decidedAt.getTime() > LOOK_FOR_LOST_RUN) {
        await this.#fail(guard, row, "GitHub never confirmed the start and no run appeared. Start it by hand if you still need it");
      }
      return;
    }
    if (row.conclusion === null && row.runId !== null) {
      row = { ...row, conclusion: await this.#conclusionOf(guard, row.runId) };
      this.#store.updateSlot(row);
      if (row.state === "rescued" && row.conclusion !== null && row.conclusion !== "success") {
        await this.#alert(`${label(guard)} for ${time(row.slotAt)} ended with "${row.conclusion}". ${row.runUrl}`);
      }
    }
    if (row.state === "rescued" && row.lateRunId === null) await this.#catchLateRun(guard, row, now);
  }

  async #conclusionOf(guard: Guard, runId: number): Promise<string | null> {
    try {
      return (await this.#github.getRun(guard.repo, runId)).conclusion;
    } catch (error) {
      if (error instanceof StatusError && error.status === 404) return "deleted";
      throw error;
    }
  }

  /** GitHub often starts its own run hours after ours. Record it, and cancel it when the user asked for that. */
  async #catchLateRun(guard: Guard, row: SlotRow, now: Date): Promise<void> {
    const checkedAt = this.#lateRunCheckedAt.get(guard.workflowId) ?? 0;
    if (now.getTime() > row.nextSlotAt.getTime() + LATE_RUN_MARGIN || now.getTime() - checkedAt < LATE_RUN_CHECK_EVERY[guard.lateRun]) return;
    this.#lateRunCheckedAt.set(guard.workflowId, now.getTime());

    const { runs } = await this.#github.listRuns(guard.repo, guard.workflowId, row.slotAt, "schedule");
    const late = runs.findLast((run) => run.createdAt < row.nextSlotAt && !this.#store.hasRun(guard.workflowId, run.id));
    if (!late) return;
    if (guard.lateRun === "cancel" && late.status !== "completed") await this.#cancel(guard, late);
    this.#store.updateSlot({ ...row, lateRunId: late.id, lateRunAt: late.createdAt });
  }

  async #cancel(guard: Guard, run: Run): Promise<void> {
    try {
      await this.#github.cancelRun(guard.repo, run.id);
    } catch (error) {
      if (!(error instanceof StatusError && error.status === 409)) throw error; // 409: it finished before we could cancel it.
    }
  }

  /** The first run since the slot that did its work and is not already counted for another slot. A run someone started by hand counts too. */
  async #findRun(guard: Guard, slotAt: Date): Promise<Run | null> {
    const { runs } = await this.#github.listRuns(guard.repo, guard.workflowId, slotAt, null);
    return runs.findLast((run) => (run.event === "schedule" || run.event === "workflow_dispatch")
      && run.branch === guard.defaultBranch && !this.#store.hasRun(guard.workflowId, run.id)) ?? null;
  }

  async #rescued(guard: Guard, row: SlotRow): Promise<void> {
    this.#store.updateSlot({ ...row, state: "rescued" });
    await this.#alert(`${label(guard)} was due at ${time(row.slotAt)} and GitHub had not started it, so Cron Backstop did. ${row.runUrl}`);
  }

  async #fail(guard: Guard, row: SlotRow, error: string): Promise<void> {
    this.#store.updateSlot({ ...row, state: "failed", error });
    await this.#alert(`${label(guard)} was due at ${time(row.slotAt)} and did not run. ${error}`);
  }

  /** One repo that is down or misconfigured must not stop the others. */
  async #isolate(what: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      console.error(`${new Date().toISOString()} ${what}: ${(error as Error).message}`);
    }
  }
}

function overdueSlot(guard: Guard, now: Date): Date | null {
  return latestSlot(guard.crons, guard.activeFrom, new Date(now.getTime() - guard.graceMinutes * MINUTE));
}

/** The conclusion stays open here, so #settle reads it and reports a failure in one place. */
function adopted(run: Run): Pick<SlotRow, "runId" | "runUrl" | "runAt"> {
  return { runId: run.id, runUrl: run.url, runAt: run.createdAt };
}

/** After downtime a slot can be so old that its run would land closer to the next one. */
function isStale(guard: Guard, row: SlotRow, now: Date): boolean {
  const steppedInAt = row.slotAt.getTime() + guard.graceMinutes * MINUTE;
  return now.getTime() > steppedInAt + (row.nextSlotAt.getTime() - steppedInAt) / 2;
}

/**
 * The guard after re-reading its workflow. When the schedule changed or the workflow came back, coverage
 * starts from now: slots that only exist under the new schedule must not be started after the fact.
 */
function refreshed(guard: Guard, workflow: Workflow | undefined, defaultBranch: string, now: Date): Guard {
  if (!workflow) return { ...guard, problem: "The workflow file is gone from the default branch" };
  const spec = parseWorkflow(workflow.source);
  const problem = findProblem(workflow.state, spec, guard, now);
  const unchanged = JSON.stringify(spec.crons) === JSON.stringify(guard.crons) && guard.problem === null;
  return { ...guard, name: workflow.name, path: workflow.path, defaultBranch, crons: spec.crons, problem, activeFrom: unchanged ? guard.activeFrom : now };
}

/** Why a dispatch could not stand in for the cron run, or null when it can. */
function findProblem(state: string, spec: WorkflowSpec, settings: GuardSettings, now: Date): string | null {
  if (state !== "active") return `GitHub has the workflow switched off (${state}). Enable it on the Actions tab`;
  if (spec.crons.length === 0) return "The workflow has no schedule";
  if (spec.dispatch === "no-trigger") return "Add `workflow_dispatch:` under `on:` so it can be started from outside";
  const missing = spec.requiredInputs.filter((name) => !settings.inputs[name]);
  if (missing.length > 0) return `The workflow needs a value for: ${missing.join(", ")}`;
  const gap = shortestGap(spec.crons, now);
  if (gap !== null && settings.graceMinutes * MINUTE >= gap) return `Runs are ${gap / MINUTE} min apart, so the wait must be shorter than that`;
  return null;
}

function isRejected(error: unknown): boolean {
  return error instanceof StatusError && error.status >= 400 && error.status < 500 && error.status !== 429;
}

function label(guard: Guard): string {
  return `${guard.repo} "${guard.name}"`;
}

function time(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}
