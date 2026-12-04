// Stand-in for a public proposal page while the database is unreachable. Plain
// HTML like the proposal itself: wakes the cluster through /api/wake and
// reloads once it answers. Prospect-facing, so it names no internals.
export function wakePageHtml(): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Loading proposal</title></head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#46556a">
<div role="status" style="text-align:center;max-width:420px;padding:24px"><p style="font-size:17px;font-weight:700;color:#1a2230;margin:0 0 6px">Loading your proposal</p>
<p style="font-size:14px;line-height:1.5;margin:0">This can take about 5 minutes. The page opens by itself when it's ready.</p></div>
<script>(function(){async function go(){try{var r=await(await fetch("/api/wake",{cache:"no-store"})).json();if(r.state==="asleep")r=await(await fetch("/api/wake",{method:"POST"})).json();if(r.state==="ready"){setTimeout(function(){location.reload()},30000);return}}catch(e){}setTimeout(go,10000)}go()})()</script>
</body></html>`;
}
