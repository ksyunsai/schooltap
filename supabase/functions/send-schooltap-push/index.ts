// Browser clients from the old cloud demo may still call this URL.
// Native guardian delivery uses guardian-ride-dispatch.
Deno.serve(() => Response.json({ error: "web_push_retired" }, {
  status: 410,
  headers: { "Cache-Control": "no-store" },
}));
