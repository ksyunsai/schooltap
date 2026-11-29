// Deploy with --no-verify-jwt: this endpoint authenticates a vehicle-scoped opaque credential.
import { guardianDispatchSecret } from '../_shared/guardian-channel.ts';

const webOrigin = "https://ksyunsai.github.io";
const cors = {
  "Access-Control-Allow-Origin": webOrigin,
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Cache-Control": "no-store",
  "Vary": "Origin",
};
function reply(status: number, message: string) {
  return Response.json({ status: message }, { status, headers: cors });
}

Deno.serve(async (request) => {
  const origin = request.headers.get("origin");
  if (origin && origin !== webOrigin) return reply(403, "denied");
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method !== "POST") return reply(405, "invalid");
  const match = /^Bearer (stv1_[0-9a-f]{64})$/.exec(request.headers.get("authorization") || "");
  if (!match) return reply(401, "denied");
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return reply(415, "invalid");
  if (Number(request.headers.get("content-length")) > 2048) return reply(413, "invalid");
  const base = Deno.env.get("SUPABASE_URL");
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!base || !service) return reply(503, "unavailable");
  const serviceHeaders = { "Content-Type": "application/json", apikey: service, Authorization: `Bearer ${service}` };
  const rpc = (fn: string, args: Record<string, unknown>) => fetch(`${base}/rest/v1/rpc/${fn}`, {
    method: "POST", headers: serviceHeaders, redirect: "error", body: JSON.stringify(args),
  });
  try {
    const reader = request.body?.getReader();
    if (!reader) return reply(400, "invalid");
    const body = new Uint8Array(2048);
    let size = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (size + value.length > body.length) { await reader.cancel(); return reply(413, "invalid"); }
      body.set(value, size);
      size += value.length;
    }
    let args;
    try { args = JSON.parse(new TextDecoder().decode(body.subarray(0, size))); } catch { return reply(400, "invalid"); }
    const { action, school_id, vehicle_id, ride_id } = args || {};
    const bounded = (v: unknown, limit: number) => typeof v === "string" && !!v.trim() && v.length <= limit;
    if (!bounded(school_id, 160) || !bounded(vehicle_id, 100) || !["check", "tap"].includes(action)
        || (action === "tap" && (!bounded(ride_id, 320) || !ride_id.startsWith("nfc-")))) return reply(400, "invalid");
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(match[1]));
    const secretHash = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const claim = crypto.randomUUID();
    const check = await rpc("schooltap_reader_push_claim", {
      p_hash: secretHash, p_school_id: school_id, p_vehicle_id: vehicle_id,
      p_ride_id: action === "tap" ? ride_id : null, p_claim: claim,
    });
    if (!check.ok) return reply(503, "unavailable");
    const state = await check.json();
    if (state === "denied") return reply(403, "denied");
    if (state === "busy") return reply(503, "busy");
    if (state === "ready" && action === "check") {
      const senderConfigured = Boolean(Deno.env.get("SCHOOLTAP_FCM_SERVICE_ACCOUNT_JSON")?.trim());
      return Response.json({ status: "ok", sender_configured: senderConfigured }, { headers: cors });
    }
    if (state === "done") return reply(200, "ok");
    if (state !== "claimed" || action !== "tap") return reply(503, "unavailable");
    let sent = false;
    try {
      const dispatch = await guardianDispatchSecret(service);
      const response = await fetch(`${base}/functions/v1/guardian-ride-dispatch`, {
        method: "POST", redirect: "error",
        headers: { ...serviceHeaders, "X-SchoolTap-Dispatch": dispatch },
        body: JSON.stringify({ school_id, ride_id, expected_vehicle_id: vehicle_id }),
      });
      sent = response.ok;
      await response.body?.cancel();
    } finally {
      const finished = await rpc("schooltap_reader_push_finish", {
        p_school_id: school_id, p_ride_id: ride_id, p_claim: claim, p_done: sent,
      });
      if (!finished.ok) return reply(503, "unavailable");
    }
    return sent ? reply(200, "ok") : reply(503, "unavailable");
  } catch {
    return reply(503, "unavailable");
  }
});
