// Auto-wake for a suspended SingleStore cluster. Helios suspends an idle
// cluster and does not resume it when a client connects, so the app asks the
// Management API to resume it. Server-only: SINGLESTORE_API_KEY can manage the
// whole organization's clusters and must never reach the browser.
//
// The site can be public, so a wake costs money anyone could trigger. Three
// limits apply: only a same-origin POST wakes the cluster (a crawler or link
// preview doing a GET never does), only a cluster SingleStore reports as
// SUSPENDED is resumed, and not within the cooldown since the last resume.
// All state lives in SingleStore's own cluster record, because serverless
// instances share no memory and the database is down at this point.

import { q, s2Configured } from "./db";

export type WakeState =
  | "ready" // the database answers
  | "starting" // resuming; poll again
  | "asleep" // suspended; a POST will wake it
  | "cooldown" // suspended, but woken too recently
  | "manual" // unreachable, and no API key to check or wake it with
  | "error";

export interface WakeStatus {
  state: WakeState;
  message?: string;
  /** cooldown only: seconds until a wake is allowed. */
  retryInSec?: number;
}

/** A workspace (Helios today) or a legacy cluster, in one shape. */
interface Target {
  kind: "workspace" | "cluster";
  id: string;
  endpoint?: string;
  state?: string;
  lastResumedAt?: string;
}

interface WorkspaceGroup {
  workspaceGroupID: string;
  terminatedAt?: string;
}

interface Workspace {
  workspaceID: string;
  endpoint?: string;
  state?: string;
  lastResumedAt?: string;
}

interface Cluster {
  clusterID: string;
  endpoint?: string;
  state?: string;
  lastResumedAt?: string;
}

const API = "https://api.singlestore.com";
const PROBE_MS = 5_000;
/** An ACTIVE cluster can take a while to accept connections after a resume. */
const STARTING_GRACE_MS = 15 * 60_000;

function cooldownMs(): number {
  const raw = process.env.SINGLESTORE_WAKE_COOLDOWN_MIN?.trim();
  const n = raw ? Number(raw) : NaN;
  return (Number.isFinite(n) && n >= 0 ? n : 30) * 60_000;
}

async function probe(): Promise<{ ok: true } | { ok: false; code: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const query = q("SELECT 1");
  query.catch(() => {}); // a rejection after the timeout must not go unhandled
  try {
    await Promise.race([
      query,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { code: "PROBE_TIMEOUT" })), PROBE_MS);
      }),
    ]);
    return { ok: true };
  } catch (e) {
    return { ok: false, code: (e as { code?: string })?.code ?? "UNKNOWN" };
  } finally {
    clearTimeout(timer);
  }
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
    headers: {
      Authorization: `Bearer ${process.env.SINGLESTORE_API_KEY?.trim()}`,
      "Content-Type": "application/json",
    },
  });
  if (!res.ok) {
    // Status only: the body may name the account.
    throw new Error(
      res.status === 401 || res.status === 403
        ? "SingleStore rejected SINGLESTORE_API_KEY."
        : `SingleStore's management API returned ${res.status}.`,
    );
  }
  return (await res.json()) as T;
}

const fromWorkspace = (w: Workspace): Target => ({
  kind: "workspace",
  id: w.workspaceID,
  endpoint: w.endpoint,
  state: w.state,
  lastResumedAt: w.lastResumedAt,
});

const fromCluster = (c: Cluster): Target => ({
  kind: "cluster",
  id: c.clusterID,
  endpoint: c.endpoint,
  state: c.state,
  lastResumedAt: c.lastResumedAt,
});

const hostOf = (endpoint?: string) => endpoint?.trim().toLowerCase().split(":")[0];

/** Helios hostnames embed the id (svc-<id>-dml...), and a suspended workspace
 *  may report no endpoint at all, so match on either. */
const matches = (t: { id: string; endpoint?: string }, host?: string) =>
  !!host && (hostOf(t.endpoint) === host || host.includes(t.id.toLowerCase()));

/** The workspace (or legacy cluster) this app connects to: by explicit id,
 *  else by endpoint. Never guesses, so nothing else in the organization can
 *  be started. */
async function findTarget(): Promise<Target> {
  const wsId = process.env.SINGLESTORE_WORKSPACE_ID?.trim();
  if (wsId) return fromWorkspace(await api<Workspace>(`/v1/workspaces/${encodeURIComponent(wsId)}`));
  const clId = process.env.SINGLESTORE_CLUSTER_ID?.trim();
  if (clId) return fromCluster(await api<Cluster>(`/v2/clusters/${encodeURIComponent(clId)}`));

  const host = hostOf(process.env.SINGLESTORE_HOST);
  let seen = 0;
  const all: Workspace[] = [];
  const groups = await api<WorkspaceGroup[]>("/v1/workspaceGroups");
  for (const g of groups.filter((g) => !g.terminatedAt)) {
    const list = await api<Workspace[]>(`/v1/workspaces?workspaceGroupID=${encodeURIComponent(g.workspaceGroupID)}`);
    seen += list.length;
    all.push(...list);
    const hit = list.find((w) => matches({ id: w.workspaceID, endpoint: w.endpoint }, host));
    if (hit) return fromWorkspace(hit);
    for (const w of list) {
      // No names or hosts in the log: only what explains a miss.
      console.error(`[s2-wake] workspace state=${w.state} endpoint=${w.endpoint ? "set" : "none"}`);
    }
  }
  // A suspended workspace reports no endpoint, and its id isn't the one in the
  // hostname. If it is the organization's only workspace, it must be this
  // app's; one that reports a different endpoint is never chosen.
  if (all.length === 1 && !all[0].endpoint) {
    console.log("[s2-wake] using the organization's only workspace");
    return fromWorkspace(all[0]);
  }
  // Older organizations still have clusters instead of workspaces.
  const clusters = await api<Cluster[]>("/v2/clusters").catch(() => [] as Cluster[]);
  seen += clusters.length;
  const hit = clusters.find((c) => matches({ id: c.clusterID, endpoint: c.endpoint }, host));
  if (hit) return fromCluster(hit);
  console.error(`[s2-wake] no match for SINGLESTORE_HOST among ${groups.length} groups / ${seen} workspaces+clusters`);
  throw new Error("No SingleStore workspace matches SINGLESTORE_HOST. Set SINGLESTORE_WORKSPACE_ID.");
}

function classify(c: Target, now: number): WakeStatus {
  const resumedAt = c.lastResumedAt ? Date.parse(c.lastResumedAt) : NaN;
  const since = Number.isNaN(resumedAt) ? Infinity : now - resumedAt;
  switch (c.state) {
    case "PENDING":
    case "RESUMING":
      return { state: "starting" };
    case "ACTIVE":
      return since < STARTING_GRACE_MS
        ? { state: "starting" }
        : { state: "error", message: "The cluster is running but isn't accepting connections." };
    case "SUSPENDED": {
      const wait = cooldownMs() - since;
      return wait > 0 ? { state: "cooldown", retryInSec: Math.ceil(wait / 1000) } : { state: "asleep" };
    }
    default:
      return { state: "error", message: `The database is in state ${c.state ?? "unknown"}.` };
  }
}

/** Current state; with `wake`, also resumes the cluster if it is suspended. */
export async function wakeStatus(wake: boolean): Promise<WakeStatus> {
  // No database configured: the app has its own no-database mode.
  if (!s2Configured()) return { state: "ready" };
  const p = await probe();
  if (p.ok) return { state: "ready" };
  if (/ACCESS_DENIED|BAD_DB/.test(p.code)) {
    return { state: "error", message: "The database refused the app's login." };
  }
  if (!process.env.SINGLESTORE_API_KEY?.trim()) return { state: "manual" };
  try {
    const target = await findTarget();
    const status = classify(target, Date.now());
    if (!wake || status.state !== "asleep") return status;
    // Auto-suspend stays on, so it sleeps again when idle.
    const base = target.kind === "workspace" ? "/v1/workspaces" : "/v2/clusters";
    await api(`${base}/${encodeURIComponent(target.id)}/resume`, {
      method: "POST",
      body: JSON.stringify({ disableAutoSuspend: false }),
    });
    console.log("[s2-wake] resume requested");
    return { state: "starting" };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(`[s2-wake] ${message}`);
    return { state: "error", message };
  }
}
