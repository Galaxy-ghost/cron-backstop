import type { RepoAudit, WorkflowAudit } from "./audit.ts";
import { Html, html } from "./html.ts";
import { shortestGap } from "./schedule.ts";
import type { Slot } from "./schedule.ts";
import type { Guard, SlotRow } from "./store.ts";

const HOUR = 3_600_000;
const CHART_SLOTS = 168;

export function homePage(guards: { guard: Guard; rows: SlotRow[] }[], error: string | null): Html {
  return layout("Cron Backstop", html`
    <section class="ask">
      <h1>Is GitHub running your cron jobs on time?</h1>
      <form action="/audit" method="get" class="search">
        <label for="repo">Repository</label>
        <input id="repo" name="repo" placeholder="owner/name" required autocomplete="off" spellcheck="false">
        <button>Check it</button>
      </form>
      ${error && html`<p class="error" role="alert">${error}</p>`}
    </section>
    <section>
      <h2>Covered workflows</h2>
      ${guards.length === 0
        ? html`<p class="empty">Nothing is covered yet. Check a repository, then press Cover on a workflow.</p>`
        : guards.map(({ guard, rows }) => guardCard(guard, rows))}
    </section>`);
}

function guardCard(guard: Guard, rows: SlotRow[]): Html {
  const rescued = rows.filter((r) => r.state === "rescued").length;
  return html`
    <article class="card">
      <header>
        <div><h3>${guard.name}</h3><p class="path"><a href="/audit?repo=${guard.repo}">${guard.repo}</a> ${guard.path}</p></div>
        <form method="post" action="/guards/${guard.workflowId}/remove"><button class="quiet">Stop covering</button></form>
      </header>
      ${guard.problem && html`<p class="error" role="alert">Not covered right now. ${guard.problem}.</p>`}
      <p class="facts">${cronText(guard)}. Steps in after ${guard.graceMinutes} min. ${guard.lateRun === "cancel" ? "Cancels" : "Allows"} GitHub's late run.
        ${rows.length > 0 && html`<strong>Started by Cron Backstop: ${rescued} of ${rows.length} recent runs.</strong>`}</p>
      ${rows.length === 0
        ? html`<p class="empty">Waiting for the first run that is due after ${stamp(guard.activeFrom)}.</p>`
        : html`<div class="scroll"><table>
            <thead><tr><th>Due</th><th>Started</th><th>By</th><th>Result</th><th>GitHub's own run</th></tr></thead>
            <tbody>${rows.map(slotRow)}</tbody></table></div>`}
    </article>`;
}

const STATE_TEXT: Record<SlotRow["state"], string> = { github: "GitHub", rescued: "Cron Backstop", dispatching: "Starting", failed: "Nobody" };

function slotRow(row: SlotRow): Html {
  return html`<tr class="${row.state}">
    <td>${stamp(row.slotAt)}</td>
    <td>${row.runAt ? html`+${duration(row.runAt.getTime() - row.slotAt.getTime())}` : "–"}</td>
    <td><span class="who">${STATE_TEXT[row.state]}</span></td>
    <td>${row.error ?? (row.runUrl ? html`<a href="${row.runUrl}">${row.conclusion ?? "running"}</a>` : "–")}</td>
    <td>${row.state !== "rescued" ? "–" : row.lateRunAt ? html`+${duration(row.lateRunAt.getTime() - row.slotAt.getTime())}` : "not seen yet"}</td>
  </tr>`;
}

export function auditPage(audit: RepoAudit, guarded: Set<number>, days: number, graceMinutes: number): Html {
  const workflows = audit.workflows.toSorted((a, b) => (b.summary.medianDelayMs ?? Infinity) - (a.summary.medianDelayMs ?? Infinity));
  return layout(audit.repo, html`
    <section class="ask">
      <p class="crumb"><a href="/">Cron Backstop</a></p>
      <h1>${headline(audit)}</h1>
      <p class="sub"><a href="https://github.com/${audit.repo}/actions?query=event%3Aschedule">${audit.repo}</a>, last ${days} days. Times are UTC.
        GitHub does not say which slot a late run belongs to, so these are the smallest delays that fit. The real worst case can be longer, not shorter.</p>
    </section>
    <section>${workflows.map((w) => workflowCard(audit, w, guarded.has(w.id), graceMinutes))}</section>`);
}

function headline(audit: RepoAudit): string {
  if (audit.workflows.length === 0) return `${audit.repo} has no scheduled workflows`;
  const due = sum(audit.workflows.map((w) => w.summary.due));
  const missed = sum(audit.workflows.map((w) => w.summary.missed));
  const onTime = sum(audit.workflows.map((w) => w.summary.onTime));
  if (due === 0) return "No run has been due yet in this period";
  if (onTime === due) return due === 1 ? "The one run due started on time" : `All ${due} runs started on time`;
  return `${due - onTime - missed} of ${due} runs started late${missed > 0 ? `, ${missed} never started` : ""}`;
}

function workflowCard(audit: RepoAudit, w: WorkflowAudit, guarded: boolean, graceMinutes: number): Html {
  const { summary, spec } = w;
  return html`
    <article class="card">
      <header><div><h3>${w.name}</h3><p class="path">${w.path}</p></div>
        <dl>
          <div><dt>Typical delay</dt><dd>${summary.medianDelayMs === null ? "–" : duration(summary.medianDelayMs)}</dd></div>
          <div><dt>Worst</dt><dd>${summary.maxDelayMs === null ? "–" : duration(summary.maxDelayMs)}</dd></div>
          <div><dt>Never ran</dt><dd class="${summary.missed > 0 ? "bad" : ""}">${summary.missed} of ${summary.due}</dd></div>
        </dl></header>
      <p class="facts">${cronText(spec)}. Checked since ${stamp(w.since)}.</p>
      ${w.slots.length > 0 && delayChart(w.slots.slice(-CHART_SLOTS))}
      ${spec.eventChecks.length > 0 && html`<div class="note"><p><strong>This file checks which event started it.</strong>
          A run started from outside takes the other branch. Set the inputs below so it does the same work, or change these lines.</p>
          <ul>${spec.eventChecks.slice(0, 6).map((c) => html`<li><a href="https://github.com/${audit.repo}/blob/${audit.defaultBranch}/${w.path}#L${c.line}">Line ${c.line}</a> <code>${c.text}</code></li>`)}</ul></div>`}
      ${coverForm(audit, w, guarded, graceMinutes)}
    </article>`;
}

function coverForm(audit: RepoAudit, w: WorkflowAudit, guarded: boolean, graceMinutes: number): Html {
  if (guarded) return html`<p class="covered">Covered. <a href="/">See its runs</a></p>`;
  if (w.state !== "active") return html`<p class="note">GitHub has this workflow switched off (${w.state}). Enable it on the Actions tab first.</p>`;
  if (w.spec.dispatch === "no-trigger") return html`<div class="note"><p>To cover it, let it be started from outside. Add one line to the file:</p><pre>on:
  <ins>workflow_dispatch:</ins>
  schedule:</pre></div>`;
  const gapMinutes = (shortestGap(w.spec.crons, audit.now) ?? 24 * HOUR) / 60_000;
  const needsInputs = w.spec.dispatch === "needs-inputs" || w.spec.eventChecks.length > 0;
  return html`
    <form method="post" action="/guards" class="cover">
      <input type="hidden" name="repo" value="${audit.repo}"><input type="hidden" name="workflowId" value="${w.id}">
      <label>Step in after <input type="number" name="graceMinutes" value="${Math.min(graceMinutes, Math.floor(gapMinutes / 2))}" min="1" max="${Math.min(1440, gapMinutes - 1)}" required> min</label>
      <label>When GitHub's run shows up later <select name="lateRun"><option value="allow">let it run too</option><option value="cancel">cancel it</option></select></label>
      ${w.spec.inputs.length > 0 && html`<details ${needsInputs && html`open`}><summary>Inputs to send (${w.spec.inputs.length})</summary>
        ${w.spec.inputs.map((name) => html`<label><code>${name}</code><input name="input.${name}" ${w.spec.requiredInputs.includes(name) ? html`required` : html`placeholder="default"`}></label>`)}</details>`}
      <button>Cover</button>
    </form>`;
}

export function errorPage(title: string, detail: string): Html {
  return layout(title, html`<section class="ask"><p class="crumb"><a href="/">Cron Backstop</a></p><h1>${title}</h1><p class="sub">${detail}</p></section>`);
}

/** One column per slot. Height is how late the run started. A full red column is a run that never started. */
function delayChart(slots: Slot[]): Html {
  const worst = Math.max(HOUR, ...slots.map((s) => (s.kind === "ran" ? s.delayMs : 0)));
  const height = 72;
  const columns = slots.map((slot, i) => {
    const h = slot.kind === "ran" ? Math.max(2, (slot.delayMs / worst) * height) : slot.kind === "missed" ? height : 2;
    const kind = slot.kind === "ran" ? (slot.delayMs < HOUR / 4 ? "ontime" : "late") : slot.kind;
    const text = slot.kind === "ran" ? `started ${duration(slot.delayMs)} late` : slot.kind === "missed" ? "never started" : "not started yet";
    return html`<rect class="${kind}" x="${i * 10}" y="${(height - h).toFixed(1)}" width="8" height="${h.toFixed(1)}"><title>Due ${stamp(slot.at)}, ${text}</title></rect>`;
  });
  const first = slots[0]!.at, last = slots.at(-1)!.at;
  return html`<figure>
    <svg viewBox="0 0 ${slots.length * 10} ${height}" preserveAspectRatio="none" role="img" aria-label="Delay of each scheduled run. The tallest late run is ${duration(worst)}.">${columns}</svg>
    <figcaption><span>${stamp(first)}</span><span class="key"><i class="ontime"></i>under 15 min <i class="late"></i>late, tallest ${duration(worst)} <i class="missed"></i>never started</span><span>${stamp(last)}</span></figcaption>
  </figure>`;
}

function cronText({ crons }: { crons: { expr: string; timezone: string }[] }): Html {
  return html`${crons.slice(0, 4).map((c, i) => html`${i > 0 && ", "}<code>${c.expr}</code>${c.timezone !== "UTC" && ` ${c.timezone}`}`)}${crons.length > 4 && ` and ${crons.length - 4} more`}`;
}

export function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h ${minutes % 60} min` : `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

function stamp(date: Date): Html {
  return html`<time datetime="${date.toISOString()}">${date.toLocaleString("en-GB", { timeZone: "UTC", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</time>`;
}

function sum(values: number[]): number {
  return values.reduce((a, b) => a + b, 0);
}

function layout(title: string, body: Html): Html {
  return html`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><link rel="stylesheet" href="/style.css"></head>
<body><main>${body}</main></body></html>`;
}
