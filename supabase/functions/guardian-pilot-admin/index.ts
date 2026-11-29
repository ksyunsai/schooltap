// All writes are scoped by a random administrator capability and a single-use-case RPC.
const actions = new Set(["status", "issue_guardian", "issue_vehicle", "bind_tag"]);
const uidFormat = /^(?:[0-9A-F]{8}|[0-9A-F]{14}|[0-9A-F]{20})$/;

function reply(status: number, body: unknown) {
  const headers: Record<string, string> = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
  if (status === 429) headers["Retry-After"] = "10";
  return Response.json(body, { status, headers });
}

async function input(req: Request) {
  const reader = req.body?.getReader();
  if (!reader) throw Error();
  const out = new Uint8Array(512);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.byteLength > out.length) { await reader.cancel(); throw Error(); }
      out.set(value, length);
      length += value.byteLength;
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(new TextDecoder().decode(out.subarray(0, length)));
}

export async function handle(req: Request) {
  if (req.method !== "POST") return reply(405, { error: "method" });
  const token = /^Bearer (sta1_[0-9a-f]{64})$/.exec(req.headers.get("authorization") || "")?.[1];
  if (!token) return reply(403, { error: "denied" });
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return reply(415, { error: "format" });
  }
  let b;
  try { b = await input(req); } catch { return reply(400, { error: "invalid" }); }
  if (!b || Array.isArray(b) || !actions.has(b.action) ||
      Object.keys(b).some(k => k !== "action" && k !== "uid") ||
      (b.action === "bind_tag" ? typeof b.uid !== "string" || !uidFormat.test(b.uid) : "uid" in b)) {
    return reply(400, { error: "invalid" });
  }
  const base = Deno.env.get("SUPABASE_URL"), key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!base || !key) return reply(503, { error: "unavailable" });
  try {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
    const p_hash = Array.from(digest, x => x.toString(16).padStart(2, "0")).join("");
    const res = await fetch(new URL("/rest/v1/rpc/schooltap_pilot_admin", base), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
      headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({ p_hash, p_action: b.action, p_uid: b.uid ?? null }),
    });
    if (!res.ok) return reply(503, { error: "unavailable" });
    const result = await res.json();
    if (result.error) {
      const statuses: Record<string, number> = { invalid: 400, denied: 403, tag_conflict: 409, rate_limited: 429 };
      const status = statuses[result.error] || 503;
      return reply(status, { error: status === 503 ? "unavailable" : result.error });
    }
    if (b.action === "status") {
      return reply(200, { student_name: result.student_name, linked_devices: result.linked_devices,
        has_tag: result.has_tag, route_id: result.route_id, sender_configured: Deno.env.has("SCHOOLTAP_FCM_SERVICE_ACCOUNT_JSON") });
    }
    if (b.action === "bind_tag") return reply(200, { ok: result.ok === true });
    return reply(200, { code: result.code, expires_at: result.expires_at });
  } catch { return reply(503, { error: "unavailable" }); }
}
Deno.serve(handle);
