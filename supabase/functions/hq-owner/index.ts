// Deploy with verify_jwt=false. Owner actions validate a Supabase Auth token and a
// private allowlist. Native activation and director status have separate credentials.
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const codePattern = /^[A-HJKMNP-Z2-9]{4}$/;
const encoder = new TextEncoder();
const ownerFields: Record<string, string[]> = {
  list: [], create_school: ["name"], issue_admin: ["school_id","label"], revoke: ["id","expected_status"],
};
const directorFields: Record<string, string[]> = {
  director_dashboard: [], director_set_vehicle: ["student_id","vehicle_id","previous_vehicle"], director_add_student: ["name","stop","request_id"],
  director_bind_tag: ["student_id","uid"], director_guardian_code: ["student_id"], director_vehicle_code: [],
};
const errors: Record<string, number> = {
  invalid:400, unauthorized:401, denied:403, not_found:404, conflict:409, on_board:422, rate_limited:429, unavailable:503,
};
type Json = Record<string, unknown>;

function randomCode(): string {
  const limit = 256 - 256 % alphabet.length;
  while (true) {
    let code = "";
    while (code.length < 4) {
      for (const byte of crypto.getRandomValues(new Uint8Array(8))) {
        if (byte < limit) code += alphabet[byte % alphabet.length];
        if (code.length === 4) break;
      }
    }
    if (/[A-Z]/.test(code) && /[2-9]/.test(code)) return code;
  }
}
function hex(buffer: ArrayBuffer) {
  return Array.from(new Uint8Array(buffer), b=>b.toString(16).padStart(2,"0")).join("");
}
function parseSession(jwt: string) {
  const parts = jwt.split(".");
  if (parts.length !== 3 || !/^[a-z0-9_-]+$/i.test(parts[1])) return null;
  try {
    const {sub,session_id} = JSON.parse(atob(parts[1].replace(/-/g,"+").replace(/_/g,"/")));
    return uuid.test(sub) && uuid.test(session_id) ? {sub,session_id} : null;
  } catch { return null; }
}
function allowFields(body: Json, fields: string[]) {
  return Object.keys(body).every(k => k === "action" || fields.includes(k)) &&
    fields.every(k => Object.hasOwn(body,k));
}
function label(value: unknown, max: number) {
  if (typeof value !== "string" || /[\x00-\x1f\x7f]/.test(value)) return null;
  const trimmed = value.trim();
  return trimmed && [...trimmed].length <= max ? trimmed : null;
}
async function readBody(req: Request) {
  if (!req.body) throw Error();
  const reader = req.body.getReader(), bytes = new Uint8Array(4096);
  let count = 0;
  try {
    while (true) {
      const {done,value} = await reader.read();
      if (done) break;
      if (count + value.length > bytes.length) { await reader.cancel(); throw Error(); }
      bytes.set(value,count);
      count += value.length;
    }
    const parsed = JSON.parse(new TextDecoder().decode(bytes.subarray(0,count)));
    if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") throw Error();
    return parsed as Json;
  } finally { reader.releaseLock(); }
}
function addressBucket(req: Request) {
  const forwarded = req.headers.get("x-forwarded-for")?.split(",").pop()?.trim();
  const address = req.headers.get("cf-connecting-ip")?.trim() || forwarded || "";
  return /^[a-f\d.:]{2,45}$/i.test(address) ? address : "shared";
}
export async function handle(req: Request) {
  const origin = req.headers.get("origin");
  const allowed = ["https://ksyunsai.github.io",Deno.env.get("SCHOOLTAP_HQ_ORIGIN")].filter(Boolean);
  const headers: Record<string,string> = {
    "Cache-Control":"no-store", "X-Content-Type-Options":"nosniff", "Vary":"Origin",
    "Access-Control-Allow-Methods":"POST, OPTIONS",
    "Access-Control-Allow-Headers":"apikey, authorization, content-type, x-client-info",
    "Access-Control-Expose-Headers":"Retry-After",
  };
  const fail = (error: string) => Response.json({error},{status: errors[error] || 503,headers});
  if (origin) {
    if (!allowed.includes(origin)) return fail("denied");
    headers["Access-Control-Allow-Origin"] = origin;
  }
  if (req.method === "OPTIONS") return new Response(null,{status:204,headers});
  if (req.method !== "POST") return Response.json({error:"method"},{status:405,headers});
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json")
    return Response.json({error:"format"},{status:415,headers});
  let body: Json;
  try { body = await readBody(req); } catch { return fail("invalid"); }
  if (typeof body.action !== "string") return fail("invalid");
  const action = body.action;
  const base = Deno.env.get("SUPABASE_URL");
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!base || !service) return fail("unavailable");
  const bearer = /^Bearer ([^\s,]{1,8192})$/i.exec(req.headers.get("authorization") || "")?.[1];
  async function rpc(name: string,args: Json): Promise<Json> {
    const response = await fetch(new URL("/rest/v1/rpc/schooltap_hq_" + name,base),{
      method:"POST",redirect:"error",signal:AbortSignal.timeout(10000),
      headers:{apikey:service!,Authorization:"Bearer " + service,"Content-Type":"application/json"},
      body:JSON.stringify(args),
    });
    if (!response.ok) throw Error();
    const data = await response.json();
    if (!data || typeof data !== "object" || Array.isArray(data)) throw Error();
    return data;
  }
  const success = (data: Json) => {
    const wait = data.retry_after_seconds;
    if (data.error === "rate_limited" && typeof wait === "number" && Number.isSafeInteger(wait) && wait > 0 && wait <= 300) {
      return Response.json({error:"rate_limited",retry_after_seconds:wait}, {
        status:429, headers:{...headers,"Retry-After":String(wait)},
      });
    }
    return typeof data.error === "string" ? fail(Object.hasOwn(errors,data.error) ? data.error : "unavailable")
      : Response.json(data,{status:200,headers});
  };
  try {
    const signer = await crypto.subtle.importKey("raw",encoder.encode(service),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
    const mac = async (domain: string,value: string) => hex(await crypto.subtle.sign("HMAC",signer,encoder.encode("schooltap/hq/v1/"+domain+"/"+value)));
    if (action === "activate_admin") {
      if (!allowFields(body,["code","deviceSecret"]) || typeof body.code !== "string" || typeof body.deviceSecret !== "string"
        || !/^[A-Za-z0-9_-]{43}$/.test(body.deviceSecret)) return fail("invalid");
      const code = body.code.trim().toUpperCase();
      if (!codePattern.test(code) || !/[A-Z]/.test(code) || !/[2-9]/.test(code)) return fail("invalid");
      return success(await rpc("activate",{
        p_hash:await mac("invite",code),p_device:await mac("device",body.deviceSecret),
        p_material:await mac("activation",code+"/"+body.deviceSecret),p_address:await mac("address",addressBucket(req)),
      }));
    }
    if (action === "director_status" || Object.hasOwn(directorFields,action)) {
      const fields = directorFields[action] || [];
      const allowsReplace = action === "director_bind_tag" && Object.hasOwn(body,"replace");
      const vehicleField = (action === "director_add_student" || action === "director_vehicle_code") && Object.hasOwn(body,"vehicle_id");
      const allowed = allowsReplace ? [...fields,"replace"] : vehicleField ? [...fields,"vehicle_id"] : fields;
      if (!allowFields(body,allowed)
        || (allowsReplace && typeof body.replace !== "boolean")) return fail("invalid");
      if (!bearer || !/^sth1_[a-f0-9]{64}$/.test(bearer)) return fail("denied");
      const hash = hex(await crypto.subtle.digest("SHA-256",encoder.encode(bearer)));
      if (action === "director_status") return success(await rpc("director_status",{p_hash:hash}));
      const args: Json = {p_hash:hash,p_action:action};
      if (vehicleField || action === "director_set_vehicle") {
        if (body.vehicle_id !== "BUS-01" && body.vehicle_id !== "BUS-02") return fail("invalid");
        args.p_vehicle_id = body.vehicle_id;
      }
      if (action === "director_set_vehicle") {
        if (body.previous_vehicle !== "BUS-01" && body.previous_vehicle !== "BUS-02") return fail("invalid");
        args.p_previous_vehicle = body.previous_vehicle;
      }
      const operation = vehicleField || action === "director_set_vehicle" || action === "director_dashboard" ? "director_fleet" : "director_ops";
      if (action === "director_add_student") {
        args.p_name = label(body.name,60);
        if (!args.p_name || typeof body.stop !== "string" || /[\x00-\x1f\x7f]/.test(body.stop)
          || [...body.stop.trim()].length > 80 || typeof body.request_id !== "string"
          || !uuid.test(body.request_id)) return fail("invalid");
        args.p_stop = body.stop.trim();
        args.p_request_id = body.request_id;
      }
      if (action === "director_guardian_code" || action === "director_bind_tag" || action === "director_set_vehicle") {
        if (typeof body.student_id !== "string" || !body.student_id.startsWith("STU-")
          || !uuid.test(body.student_id.slice(4))) return fail("invalid");
        args.p_student_id = body.student_id;
      }
      if (action === "director_bind_tag") {
        if (typeof body.uid !== "string") return fail("invalid");
        if (body.replace === true) args.p_action = "director_replace_tag";
        const uid = body.uid.replace(/[: -]/g,"").toUpperCase();
        if (!/^(?:[0-9A-F]{8}|[0-9A-F]{14}|[0-9A-F]{20})$/.test(uid)) return fail("invalid");
        args.p_uid = uid;
      }
      if (action === "director_guardian_code" || action === "director_vehicle_code") {
        for (let attempt=0; attempt<5; attempt++) {
          const code = randomCode();
          // The published guardian and vehicle clients redeem four characters via the STAP namespace.
          args.p_code_hash = hex(await crypto.subtle.sign("HMAC",signer,encoder.encode("schooltap-short-code/v1/STAP"+code)));
          const result = await rpc(operation,args);
          if (result.error === "collision") continue;
          return success(result.error ? result : {...result,code});
        }
        return fail("unavailable");
      }
      return success(await rpc(operation,args));
    }
    if (!Object.hasOwn(ownerFields,action) || !allowFields(body,ownerFields[action])) return fail("invalid");
    const claims = bearer ? parseSession(bearer) : null;
    if (!claims) return fail("unauthorized");
    const user = await fetch(new URL("/auth/v1/user",base),{
      headers:{apikey:service,Authorization:"Bearer "+bearer},redirect:"error",signal:AbortSignal.timeout(10000),
    });
    if (!user.ok) return fail(user.status===429 ? "rate_limited" : user.status>=500 ? "unavailable" : "unauthorized");
    const identity = await user.json();
    if (identity.id !== claims.sub || identity.is_anonymous === true || !identity.email_confirmed_at) return fail("denied");
    const args: Json = {p_action:action,p_user:identity.id,p_session:claims.session_id};
    if (action === "create_school") {
      args.p_text = label(body.name,60);
      if (!args.p_text) return fail("invalid");
    } else if (action === "revoke") {
      if (typeof body.id !== "string" || !uuid.test(body.id)) return fail("invalid");
      if (body.expected_status !== "pending" && body.expected_status !== "active") return fail("invalid");
      args.p_director = body.id;
      args.p_text = body.expected_status;
    } else if (action === "issue_admin") {
      if (typeof body.school_id !== "string" || !uuid.test(body.school_id)) return fail("invalid");
      args.p_text = label(body.label,40);
      if (!args.p_text) return fail("invalid");
      args.p_school = body.school_id;
      for (let i=0;i<5;i++) {
        const code = randomCode();
        const result = await rpc("owner",{...args,p_code_hash:await mac("invite",code)});
        if (result.error==="collision") continue;
        return success(result.error ? result : {...result,code});
      }
      return fail("unavailable");
    }
    return success(await rpc("owner",args));
  } catch { return fail("unavailable"); }
}
Deno.serve(handle);
