import { Cron } from "croner";
import { parse } from "yaml";

export type CronLine = { expr: string; timezone: string };

export type WorkflowSpec = {
  crons: CronLine[];
  /** Whether the workflow can be started through the workflow_dispatch API as it is written today. */
  dispatch: "ready" | "no-trigger" | "needs-inputs";
  /** Names of the inputs a dispatch can pass, and of those it must pass. */
  inputs: string[];
  requiredInputs: string[];
  /** Lines that branch on the event name. They behave differently when a dispatch replaces a cron run. */
  eventChecks: { line: number; text: string }[];
};

export type Run = {
  id: number;
  event: string;
  branch: string | null;
  createdAt: Date;
  status: string;
  conclusion: string | null;
  url: string;
};

export type Slot =
  | { at: Date; kind: "ran"; run: Run; delayMs: number }
  | { at: Date; kind: "missed" }
  | { at: Date; kind: "waiting" };

export type Summary = {
  due: number;
  ran: number;
  missed: number;
  onTime: number;
  medianDelayMs: number | null;
  maxDelayMs: number | null;
};

const MINUTE = 60_000;
const GITHUB_MIN_INTERVAL = 5 * MINUTE;
/** An unserved slot stays "waiting" this long, because GitHub does start some runs many hours late. */
const GIVE_UP_AFTER = 24 * 60 * MINUTE;

const EVENT_CHECK = /github\.event_name\s*[!=]=\s*['"](schedule|workflow_dispatch)['"]|github\.event\.schedule/;

export function parseWorkflow(source: string): WorkflowSpec {
  const doc: unknown = parse(source, { logLevel: "silent" });
  const on = isRecord(doc) ? doc["on"] : undefined;
  return {
    crons: parseCrons(isRecord(on) ? on["schedule"] : undefined),
    ...parseDispatch(on),
    eventChecks: source.split("\n").flatMap((raw, i) => {
      const text = raw.trim();
      return !text.startsWith("#") && EVENT_CHECK.test(text) ? [{ line: i + 1, text }] : [];
    }),
  };
}

function parseCrons(schedule: unknown): CronLine[] {
  if (!Array.isArray(schedule)) return [];
  return schedule.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry["cron"] !== "string") return [];
    const line = { expr: entry["cron"].trim(), timezone: typeof entry["timezone"] === "string" ? entry["timezone"] : "UTC" };
    return isValid(line) ? [line] : [];
  });
}

function parseDispatch(on: unknown): Pick<WorkflowSpec, "dispatch" | "inputs" | "requiredInputs"> {
  const named = on === "workflow_dispatch" || (Array.isArray(on) && on.includes("workflow_dispatch"));
  if (named) return { dispatch: "ready", inputs: [], requiredInputs: [] };
  if (!isRecord(on) || !("workflow_dispatch" in on)) return { dispatch: "no-trigger", inputs: [], requiredInputs: [] };
  const trigger = on["workflow_dispatch"];
  const inputs = isRecord(trigger) && isRecord(trigger["inputs"]) ? trigger["inputs"] : {};
  const requiredInputs = Object.entries(inputs).flatMap(([name, input]) =>
    isRecord(input) && input["required"] === true && input["default"] === undefined ? [name] : []);
  return { dispatch: requiredInputs.length > 0 ? "needs-inputs" : "ready", inputs: Object.keys(inputs), requiredInputs };
}

function isValid(line: CronLine): boolean {
  try {
    cronOf(line).nextRun();
    return true;
  } catch {
    return false;
  }
}

/** GitHub accepts "20/15" as "from minute 20, every 15", which croner only allows with sloppyRanges. */
function cronOf(line: CronLine): Cron {
  return new Cron(line.expr, { timezone: line.timezone, mode: "5-part", sloppyRanges: true, paused: true });
}

/**
 * Every time a run was due in [from, to], oldest first. GitHub runs a cron at most every five minutes, so
 * only the first match in each five-minute block of the clock counts. Fixed blocks keep the answer the same
 * wherever the window starts.
 */
export function slotsBetween(crons: CronLine[], from: Date, to: Date): Date[] {
  const times = new Set<number>();
  for (const line of crons) {
    const cron = cronOf(line);
    let lastBlock = -1;
    let next = cron.nextRun(new Date(blockOf(from) * GITHUB_MIN_INTERVAL - 1000));
    while (next && next <= to) {
      const block = blockOf(next);
      if (block !== lastBlock && next >= from) times.add(next.getTime());
      lastBlock = block;
      next = cron.nextRun(next);
    }
  }
  return [...times].sort((a, b) => a - b).map((t) => new Date(t));
}

function blockOf(date: Date): number {
  return Math.floor(date.getTime() / GITHUB_MIN_INTERVAL);
}

/** The first time a run is due after `slot`, or `horizon` when none is due before it. */
export function nextSlot(crons: CronLine[], slot: Date, horizon: Date): Date {
  return slotsBetween(crons, new Date(slot.getTime() + 1000), horizon)[0] ?? horizon;
}

/** The shortest time between two runs in the week after `from`, or null when fewer than two are due. */
export function shortestGap(crons: CronLine[], from: Date): number | null {
  const slots = slotsBetween(crons, from, new Date(from.getTime() + 8 * 24 * 60 * MINUTE));
  const gaps = slots.slice(1).map((slot, i) => slot.getTime() - slots[i]!.getTime());
  return gaps.length > 0 ? gaps.reduce((a, b) => Math.min(a, b)) : null;
}

/** The latest time a run was due in [from, to]. Looks back in growing steps so frequent crons stay cheap. */
export function latestSlot(crons: CronLine[], from: Date, to: Date): Date | null {
  for (const hours of [1, 24, 24 * 7, 24 * 32, 24 * 366]) {
    const start = new Date(Math.max(from.getTime(), to.getTime() - hours * 60 * MINUTE));
    const slot = slotsBetween(crons, start, to).at(-1);
    if (slot) return slot;
    if (start.getTime() === from.getTime()) return null;
  }
  return null;
}

/**
 * Pair each run with the slot it served. GitHub does not say which slot a late run belongs to. We take the
 * most recent slots that can explain the runs, then pair them in order. No other pairing has a smaller total
 * or a smaller worst delay.
 */
export function matchRuns(slots: Date[], runs: Run[], now: Date): Slot[] {
  const taken = new Set<number>();
  const matched: Run[] = [];
  for (const run of runs.toSorted((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
    const slot = slots.findLast((at) => at <= run.createdAt && !taken.has(at.getTime()));
    if (!slot) continue;
    taken.add(slot.getTime());
    matched.push(run);
  }
  const served = new Map([...taken].sort((a, b) => a - b).map((at, i) => [at, matched[i]!]));
  const lastServed = [...served.keys()].at(-1) ?? -Infinity;
  return slots.map((at): Slot => {
    const run = served.get(at.getTime());
    if (run) return { at, kind: "ran", run, delayMs: run.createdAt.getTime() - at.getTime() };
    const givenUp = at.getTime() < lastServed || now.getTime() - at.getTime() > GIVE_UP_AFTER;
    return { at, kind: givenUp ? "missed" : "waiting" };
  });
}

export function summarize(slots: Slot[], graceMs: number): Summary {
  const delays = slots.flatMap((s) => (s.kind === "ran" ? [s.delayMs] : [])).sort((a, b) => a - b);
  const missed = slots.filter((s) => s.kind === "missed").length;
  return {
    due: delays.length + missed,
    ran: delays.length,
    missed,
    onTime: delays.filter((d) => d <= graceMs).length,
    medianDelayMs: median(delays),
    maxDelayMs: delays.at(-1) ?? null,
  };
}

export function median(sorted: number[]): number | null {
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
