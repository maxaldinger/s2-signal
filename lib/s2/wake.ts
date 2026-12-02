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

interface Cluster {
  clusterID: string;
  endpoint?: string;
  state?: string;
  lastResumedAt?: string;
}

const API = "https://api.singlestore.com/v2/clusters";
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

/** The cluster this app connects to: by explicit id, else by endpoint. Never
 *  guesses, so another cluster in the organization can't be started. */
async function findCluster(): Promise<Cluster> {
  const id = process.env.SINGLESTORE_CLUSTER_ID?.trim();
  if (id) return api<Cluster>(`/${encodeURIComponent(id)}`);
  const host = process.env.SINGLESTORE_HOST?.trim().toLowerCase();
  const all = await api<Cluster[]>("");
  const hit = all.find((c) => c.endpoint?.toLowerCase().split(":")[0] === host);
  if (!hit) {
    throw new Error("No SingleStore cluster matches SINGLESTORE_HOST. Set SINGLESTORE_CLUSTER_ID.");
  }
  return hit;
}

function classify(c: Cluster, now: number): WakeStatus {
  const resumedAt = c.lastResumedAt ? Date.parse(c.lastResumedAt) : NaN;
  const since = Number.isNaN(resumedAt) ? Infinity : now - resumedAt;
  switch (c.state) {
    case "PENDING":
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
      return { state: "error", message: `The cluster is in state ${c.state ?? "unknown"}.` };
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
    const cluster = await findCluster();
    const status = classify(cluster, Date.now());
    if (!wake || status.state !== "asleep") return status;
    // Auto-suspend stays on (the API's default), so it sleeps again when idle.
    await api(`/${encodeURIComponent(cluster.clusterID)}/resume`, { method: "POST", body: "{}" });
    console.log("[s2-wake] resume requested");
    return { state: "starting" };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(`[s2-wake] ${message}`);
    return { state: "error", message };
  }
}
