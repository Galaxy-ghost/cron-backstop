import type { Run } from "./schedule.ts";

export type Repo = `${string}/${string}`;

export type Workflow = { id: number; name: string; path: string; state: string; source: string };

export type WorkflowList = { defaultBranch: string; private: boolean; workflows: Workflow[] };

export class StatusError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function parseRepo(input: string): Repo | null {
  const match = /^(?:https?:\/\/github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/.*)?$/.exec(input.trim());
  return match ? `${match[1]}/${match[2]}` : null;
}

/** GitHub stops listing filtered runs after 1,000 results. */
const MAX_RUN_PAGES = 10;
export const MAX_FILE_COMMITS = 100;

export class GitHub {
  readonly #token: string;
  readonly #api: string;

  constructor(token: string, api: string) {
    this.#token = token;
    this.#api = api;
  }

  async listWorkflows(repo: Repo): Promise<WorkflowList> {
    const [owner, name] = repo.split("/");
    const [listed, tree] = await Promise.all([
      this.#request<{ workflows: { id: number; name: string; path: string; state: string }[] }>(
        "GET", `/repos/${repo}/actions/workflows?per_page=100`),
      this.#graphql<{ repository: { isPrivate: boolean; defaultBranchRef: { name: string } | null; object: { entries: { name: string; object: { text?: string | null } }[] } | null } | null }>(
        `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){isPrivate defaultBranchRef{name}
          object(expression:"HEAD:.github/workflows"){... on Tree{entries{name object{... on Blob{text}}}}}}}`,
        { owner, name }),
    ]);
    if (!tree.repository) throw new StatusError(404, `${repo} was not found, or the token cannot see it`);
    const sources = new Map(tree.repository.object?.entries.map((e) => [`.github/workflows/${e.name}`, e.object.text ?? ""]));
    return {
      defaultBranch: tree.repository.defaultBranchRef?.name ?? "main",
      private: tree.repository.isPrivate,
      workflows: listed.workflows.flatMap(({ id, name, path, state }) => {
        const source = sources.get(path);
        return source === undefined ? [] : [{ id, name, path, state, source }];
      }),
    };
  }

  /** Runs created at or after `since`. `completeSince` is later than `since` when GitHub truncated the list. */
  async listRuns(repo: Repo, workflowId: number, since: Date, event: string | null): Promise<{ runs: Run[]; completeSince: Date }> {
    const runs: Run[] = [];
    for (let page = 1; page <= MAX_RUN_PAGES; page++) {
      const query = new URLSearchParams({ created: `>=${isoSeconds(since)}`, per_page: "100", page: String(page) });
      if (event) query.set("event", event);
      const body = await this.#request<{ workflow_runs: RawRun[] }>("GET", `/repos/${repo}/actions/workflows/${workflowId}/runs?${query}`);
      runs.push(...body.workflow_runs.map(toRun));
      if (body.workflow_runs.length < 100) return { runs, completeSince: since };
    }
    return { runs, completeSince: runs.at(-1)!.createdAt };
  }

  async getRun(repo: Repo, runId: number): Promise<Run> {
    return toRun(await this.#request<RawRun>("GET", `/repos/${repo}/actions/runs/${runId}`));
  }

  /** Older sources of a workflow file, newest first: the file as it was before each commit since `since`. */
  async listFileHistory(repo: Repo, path: string, since: Date): Promise<{ changedAt: Date; before: string | null }[]> {
    const query = new URLSearchParams({ path, since: isoSeconds(since), per_page: String(MAX_FILE_COMMITS) });
    const commits = await this.#request<{ sha: string; commit: { committer: { date: string } } }[]>("GET", `/repos/${repo}/commits?${query}`);
    if (commits.length === 0) return [];
    const [owner, name] = repo.split("/");
    const fields = commits.map((c, i) => `c${i}:object(expression:${JSON.stringify(`${c.sha}^:${path}`)}){... on Blob{text}}`);
    const { repository } = await this.#graphql<{ repository: Record<string, { text?: string } | null> }>(
      `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${fields.join("\n")}}}`, { owner, name });
    return commits.map((c, i) => ({ changedAt: new Date(c.commit.committer.date), before: repository[`c${i}`]?.text ?? null }));
  }

  async dispatch(repo: Repo, workflowId: number, ref: string, inputs: Record<string, string>): Promise<{ runId: number; url: string }> {
    const body = await this.#request<{ workflow_run_id: number; html_url: string }>(
      "POST", `/repos/${repo}/actions/workflows/${workflowId}/dispatches`, { ref, inputs });
    return { runId: body.workflow_run_id, url: body.html_url };
  }

  async cancelRun(repo: Repo, runId: number): Promise<void> {
    await this.#request("POST", `/repos/${repo}/actions/runs/${runId}/cancel`);
  }

  async #graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const body = await this.#request<{ data?: T; errors?: { type?: string; message: string }[] }>("POST", "/graphql", { query, variables });
    if (body.data) return body.data;
    const error = body.errors?.[0];
    throw new StatusError(error?.type === "NOT_FOUND" ? 404 : 502, error?.message ?? "GitHub returned no data");
  }

  async #request<T>(method: string, path: string, payload?: unknown): Promise<T> {
    const response = await fetch(this.#api + path, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${this.#token}`,
        "user-agent": "cron-backstop",
        "x-github-api-version": "2026-03-10",
      },
      body: payload === undefined ? null : JSON.stringify(payload),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await response.text();
    if (!response.ok) throw new StatusError(response.status, errorMessage(text) ?? response.statusText);
    return (text ? JSON.parse(text) : {}) as T;
  }
}

type RawRun = { id: number; event: string; head_branch: string | null; created_at: string; status: string; conclusion: string | null; html_url: string };

function toRun(raw: RawRun): Run {
  return { id: raw.id, event: raw.event, branch: raw.head_branch, createdAt: new Date(raw.created_at), status: raw.status, conclusion: raw.conclusion, url: raw.html_url };
}

function isoSeconds(date: Date): string {
  return date.toISOString().replace(/\.\d+Z$/, "Z");
}

function errorMessage(text: string): string | null {
  try {
    return (JSON.parse(text) as { message?: string }).message ?? null;
  } catch {
    return null;
  }
}
