import { MAX_FILE_COMMITS } from "./github.ts";
import type { GitHub, Repo, Workflow } from "./github.ts";
import { matchRuns, parseWorkflow, slotsBetween, summarize } from "./schedule.ts";
import type { Slot, Summary, WorkflowSpec } from "./schedule.ts";

export type WorkflowAudit = {
  id: number;
  name: string;
  path: string;
  state: string;
  spec: WorkflowSpec;
  /** Start of the period checked: the window start, or the last change to the cron lines if later. */
  since: Date;
  slots: Slot[];
  summary: Summary;
};

export type RepoAudit = { repo: Repo; defaultBranch: string; private: boolean; now: Date; workflows: WorkflowAudit[] };

const DAY = 86_400_000;
/** Runs just inside the window can belong to slots before it, so matching starts earlier than the report. */
const LEAD_IN = 2 * DAY;

export async function auditRepo(github: GitHub, repo: Repo, options: { days: number; graceMs: number; now: Date }): Promise<RepoAudit> {
  const { defaultBranch, private: isPrivate, workflows } = await github.listWorkflows(repo);
  const scheduled = workflows.flatMap((workflow) => {
    const spec = parseWorkflow(workflow.source);
    return spec.crons.length > 0 ? [{ workflow, spec }] : [];
  });
  const audits = await Promise.all(scheduled.map(({ workflow, spec }) => auditWorkflow(github, repo, workflow, spec, options)));
  return { repo, defaultBranch, private: isPrivate, now: options.now, workflows: audits };
}

async function auditWorkflow(
  github: GitHub, repo: Repo, workflow: Workflow, spec: WorkflowSpec, { days, graceMs, now }: { days: number; graceMs: number; now: Date },
): Promise<WorkflowAudit> {
  const windowStart = new Date(now.getTime() - days * DAY);
  const leadIn = new Date(windowStart.getTime() - LEAD_IN);
  const [{ runs, completeSince }, cronsSince] = await Promise.all([
    github.listRuns(repo, workflow.id, leadIn, "schedule"),
    lastCronChange(github, repo, workflow.path, spec, leadIn),
  ]);
  const matchFrom = later(completeSince, cronsSince ?? leadIn);
  const since = later(windowStart, matchFrom);
  const slots = matchRuns(slotsBetween(spec.crons, matchFrom, now), runs, now).filter((slot) => slot.at >= since);
  return { id: workflow.id, name: workflow.name, path: workflow.path, state: workflow.state, spec, since, slots, summary: summarize(slots, graceMs) };
}

/** When the cron lines last changed since `since`, or null if they did not. Other edits to the file do not count. */
async function lastCronChange(github: GitHub, repo: Repo, path: string, spec: WorkflowSpec, since: Date): Promise<Date | null> {
  const current = JSON.stringify(spec.crons);
  const history = await github.listFileHistory(repo, path, since);
  const change = history.find(({ before }) => before === null || cronsOf(before) !== current);
  // With a full page of commits there may be older ones we did not see, so vouch only for the ones we did.
  return (change ?? (history.length === MAX_FILE_COMMITS ? history.at(-1) : undefined))?.changedAt ?? null;
}

function cronsOf(source: string): string | null {
  try {
    return JSON.stringify(parseWorkflow(source).crons);
  } catch {
    return null;
  }
}

function later(a: Date, b: Date): Date {
  return a > b ? a : b;
}
