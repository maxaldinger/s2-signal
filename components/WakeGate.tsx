"use client";

import { useEffect, useState } from "react";
import { Database, Loader2 } from "lucide-react";
import type { WakeStatus } from "@/lib/s2/wake";

// Covers the app while the SingleStore cluster is suspended, wakes it, and
// reloads once it answers. Renders nothing when the database is up, so a
// normal load is unaffected.

const POLL_MS = 10_000;
const SETTLE_MS = 30_000;

export function WakeGate() {
  const [status, setStatus] = useState<WakeStatus | null>(null);
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    let stopped = false;
    let wasDown = false;
    let timer: ReturnType<typeof setTimeout>;
    const started = Date.now();

    const check = async () => {
      try {
        let s = (await (await fetch("/api/wake", { cache: "no-store" })).json()) as WakeStatus;
        if (!stopped && s.state === "asleep") {
          s = (await (await fetch("/api/wake", { method: "POST" })).json()) as WakeStatus;
        }
        if (stopped) return;
        if (s.state === "ready") {
          // Everything on the page loaded against a dead database: start over,
          // after a pause. Other server instances can keep failing to resolve
          // the just-woken hostname for a little while.
          if (wasDown) {
            setStatus({ state: "starting" });
            timer = setTimeout(() => window.location.reload(), SETTLE_MS);
          }
          return;
        }
        wasDown = true;
        setStatus(s);
      } catch {
        // A failed check is not evidence that the database is down.
      }
      if (stopped) return;
      setElapsed(Math.round((Date.now() - started) / 1000));
      timer = setTimeout(check, POLL_MS);
    };
    void check();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, []);

  if (!status) return null;

  const waiting = status.state === "starting" || status.state === "asleep";
  const title = waiting
    ? "Waking up the database"
    : status.state === "cooldown"
      ? "The database is asleep"
      : "The database is unavailable";
  const body = waiting
    ? "It sleeps when nobody is using it. Starting takes about 5 minutes, and this page loads by itself when it's ready."
    : status.state === "cooldown"
      ? `It was started recently. It can start again in about ${Math.max(1, Math.ceil((status.retryInSec ?? 60) / 60))} min, and this page will do that for you.`
      : status.state === "manual"
        ? "It may be asleep. Resume the cluster in the SingleStore portal, and this page will load by itself."
        : (status.message ?? "Something went wrong.");

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed inset-0 z-[100] flex items-center justify-center bg-ink-950 px-4"
    >
      <div className="w-full max-w-md rounded-2xl border border-ink-800 bg-ink-900 p-6 text-center shadow-xl sm:p-8">
        <span className="mx-auto mb-4 flex h-11 w-11 items-center justify-center rounded-lg border border-neon-600/40 bg-neon-500/10 text-neon-400">
          {waiting ? <Loader2 className="h-5 w-5 animate-spin" /> : <Database className="h-5 w-5" />}
        </span>
        <h1 className="text-lg font-bold tracking-tight text-ink-50">{title}</h1>
        <p className="mt-2 text-sm leading-relaxed text-ink-400">{body}</p>
        {waiting && (
          <p className="mt-4 font-mono text-[11px] text-ink-500">
            waiting {Math.floor(elapsed / 60)}m {String(elapsed % 60).padStart(2, "0")}s
          </p>
        )}
      </div>
    </div>
  );
}
