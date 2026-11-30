"use strict";

const project = "https://vhwdxgpnubmieytjuaaw.supabase.co";
const publishableKey = "sb_publishable_a1wskWpsTK2RVbpfAQe5JQ_poImJpDw";
const byId = (id) => document.getElementById(id);
const dateFormat = new Intl.DateTimeFormat("ko-KR", {
  year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"
});
let session = null;
let schools = [];
let directors = [];
let selected = "";
let busy = false;
let confirmAction = null;
let codeExpiry = 0;
let listTimestamp = 0;
let loadFailed = false;
let pageGeneration = 0;
let firstLogin = false;
let mailAddress = "";
let mailType = "email";
const verificationKey = "schooltap.hq.mail-verification";
const sendCooldownKey = "schooltap.hq.mail-next-request";
let nextMailRequest = 0;
try { nextMailRequest = Number(localStorage.getItem(sendCooldownKey)) || 0; } catch { /* In-memory cooldown still applies. */ }
const callback = new URL(location.href).searchParams.get("code");
const passwordLoginRequested = new URL(location.href).searchParams.get("login") === "1";
if (location.search || location.hash) history.replaceState(null, "", location.pathname);

function notice(id, message = "", error = false) {
  const node = byId(id);
  node.textContent = message;
  node.classList.toggle("error", error);
  node.hidden = !message;
}

function dateText(value) {
  const stamp = Date.parse(value);
  return Number.isFinite(stamp) ? dateFormat.format(stamp) : "";
}

function dismissCode() {
  byId("issued-code").textContent = "";
  byId("code-owner").textContent = "";
  byId("code-expiry").textContent = "";
  byId("copy-status").textContent = "";
  codeExpiry = 0;
}

function lock(message = "") {
  session = null;
  schools = [];
  directors = [];
  selected = "";
  confirmAction = null;
  dismissCode();
  document.querySelectorAll("dialog[open]").forEach(dialog => dialog.close());
  byId("school-list").replaceChildren();
  byId("directors").replaceChildren();
  byId("school-title").textContent = "학원 선택";
  byId("director-label").value = "";
  byId("school-name").value = "";
  byId("password").value = "";
  byId("email-proof").value = "";
  setLoginMode(false);
  byId("workspace").hidden = true;
  byId("logout").hidden = true;
  byId("login").hidden = false;
  byId("main-title").blur();
  notice("workspace-message");
  notice("school-error");
  notice("login-message", message, Boolean(message));
}

class RequestError extends Error {
  constructor(status, code, retryAfter = null) {
    super(code);
    this.status = status;
    const seconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : 0;
    this.retryAt = seconds ? Date.now() + seconds * 1000 : Date.parse(retryAfter || "");
  }
}

async function request(path, body, token) {
  const generation = pageGeneration;
  const headers = {"Content-Type": "application/json", apikey: publishableKey};
  if (token) headers.Authorization = "Bearer " + token;
  const response = await fetch(project + path, {
    method: "POST", headers, body: JSON.stringify(body), cache: "no-store",
    credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(20000)
  });
  const data = await response.json().catch(() => null);
  if (generation !== pageGeneration) throw new Error("page_left");
  if (!response.ok) throw new RequestError(response.status, data?.error_code || data?.error || "request_failed", response.headers.get("Retry-After"));
  return data;
}

function readSession(data) {
  if (!data?.access_token || !data.refresh_token || !Number.isFinite(data.expires_in)) {
    throw new RequestError(401, "unauthorized");
  }
  return {
    access: data.access_token, refresh: data.refresh_token,
    expires: Date.now() + data.expires_in * 1000
  };
}

async function owner(action, fields = {}) {
  if (!session) throw new RequestError(401, "unauthorized");
  if (session.expires <= Date.now() + 30000) {
    try {
      const data = await request("/auth/v1/token?grant_type=refresh_token", {refresh_token: session.refresh});
      session = readSession(data);
    } catch (error) {
      if (error.status === 400 || error.status === 401 || error.status === 403) {
        lock("로그인 시간이 만료됐습니다. 다시 로그인해 주세요.");
      }
      throw error;
    }
  }
  try {
    const data = await request("/functions/v1/hq-owner", {action, ...fields}, session.access);
    if (!data || typeof data !== "object") throw new Error("unexpected_response");
    return data;
  } catch (error) {
    if (error.status === 401) lock("로그인 시간이 만료됐습니다. 다시 로그인해 주세요.");
    if (error.status === 403) lock("이 계정에는 본사 운영 권한이 없습니다.");
    throw error;
  }
}

function friendly(error, fallback) {
  if (error.status === 429) return "요청이 많습니다. 잠시 뒤 다시 시도해 주세요.";
  if (error.status === 409) return fallback || "이미 등록됐거나 상태가 변경되었습니다. 새로고침 후 확인해 주세요.";
  if (error.status === 400) return "입력한 내용을 확인해 주세요.";
  return "서버 응답을 확인하지 못했습니다. 연결 상태를 확인하고 새로고침해 주세요.";
}

function verificationMessage(error) {
  if (error.message === "otp_expired" || error.message === "flow_state_expired")
    return "이 인증의 유효시간이 지났습니다. 본사 연결을 마쳤다면 비밀번호로 로그인하세요. 처음 연결 중이라면 가장 최근 메일을 확인하세요.";
  if (error.message === "bad_code_verifier" || error.message === "flow_state_not_found")
    return "이 링크와 일치하는 인증 요청을 찾지 못했습니다. 메일을 요청한 브라우저에서 가장 최근에 받은 링크를 사용해 주세요.";
  if ([400, 401, 403, 422].includes(error.status))
    return "인증을 확인할 수 없습니다. 이메일과 가장 최근에 받은 링크 또는 인증번호를 확인해 주세요.";
  return friendly(error);
}

function setMailCooldown(until) {
  nextMailRequest = Math.max(nextMailRequest, until);
  try { localStorage.setItem(sendCooldownKey, String(nextMailRequest)); } catch { /* In-memory fallback. */ }
  updateMailControls();
}

function updateMailControls() {
  const seconds = Math.max(0, Math.ceil((nextMailRequest - Date.now()) / 1000));
  byId("send-email-again").disabled = byId("existing-email").disabled = busy || seconds > 0;
  byId("login-submit").disabled = busy || (firstLogin && seconds > 0);
  const wait = byId("mail-wait");
  wait.hidden = !seconds || !firstLogin;
  if (!wait.hidden) {
    const duration = seconds >= 60 ? Math.ceil(seconds / 60) + "분" : seconds + "초";
    wait.textContent = "이 브라우저의 재요청 대기 " + duration + " · 이미 받은 메일은 확인할 수 있습니다.";
  }
}

function controls() {
  document.querySelectorAll("button, input").forEach(control => { control.disabled = busy; });
  byId("director-label").disabled = busy || loadFailed || !selected;
  byId("issue-form").querySelector("button").disabled = busy || loadFailed || !selected;
  document.querySelectorAll(".entry-action").forEach(control => { control.disabled = busy || loadFailed; });
  updateMailControls();
}

async function run(action) {
  if (busy) return;
  busy = true;
  controls();
  try {
    await action();
  } catch (error) {
    if (!byId("workspace").hidden) notice("workspace-message", friendly(error), true);
    else if (byId("login-message").hidden) notice("login-message", friendly(error), true);
  } finally {
    busy = false;
    controls();
  }
}

function effectiveStatus(director) {
  return director.status === "pending" && Date.parse(director.expires_at) <= Date.now() ? "expired" : director.status;
}

function directorRow(director) {
  const row = document.createElement("li");
  const info = document.createElement("div");
  info.className = "director-info";
  const heading = document.createElement("div");
  heading.className = "director-heading";
  const label = document.createElement("strong");
  label.textContent = director.label;
  const status = effectiveStatus(director);
  const captions = {pending: "연결 대기", active: "연결됨", expired: "기간 만료", revoked: director.activated_at ? "권한 회수" : "발급 취소"};
  const badge = document.createElement("span");
  badge.className = "status";
  if (status === "pending" || status === "active") badge.classList.add(status);
  badge.textContent = captions[status] || "상태 확인 필요";
  heading.append(label, badge);
  const dates = document.createElement("p");
  dates.className = "date";
  const relevant = status === "active" ? "연결 " + dateText(director.activated_at)
    : status === "revoked" ? "처리 " + dateText(director.revoked_at)
    : "만료 " + dateText(director.expires_at);
  dates.textContent = "발급 " + dateText(director.created_at) + " · " + relevant;
  info.append(heading, dates);
  row.append(info);
  if (status === "pending" || status === "active") {
    const active = status === "active";
    const actionName = active ? "권한 회수" : "코드 취소";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "entry-action";
    button.textContent = actionName;
    button.setAttribute("aria-label", director.label + " " + actionName);
    button.addEventListener("click", () => {
      const body = active
        ? director.label + " 원장님의 연결 기기에서 학원 관리 권한을 회수합니다."
        : director.label + " 원장님에게 발급한 코드를 취소합니다. 취소한 코드로는 기기를 연결할 수 없습니다.";
      confirmChange(actionName, body, async () => {
        await owner("revoke", {id: director.id, expected_status: status});
        await refresh(selected);
        notice("workspace-message", actionName + "를 완료했습니다.");
      });
    });
    row.append(button);
  }
  return row;
}

function renderSchools() {
  const items = schools.map(school => {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "school-choice";
    button.textContent = school.name;
    button.setAttribute("aria-current", String(school.id === selected));
    button.addEventListener("click", () => {
      if (selected === school.id) return;
      selected = school.id;
      byId("director-label").value = "";
      notice("workspace-message");
      render();
      byId("school-list").querySelector('[aria-current="true"]')?.focus();
    });
    item.append(button);
    return item;
  });
  byId("school-list").replaceChildren(...items);
}

function render() {
  renderSchools();
  const school = schools.find(item => item.id === selected);
  byId("schools-empty").hidden = schools.length > 0;
  byId("school-title").textContent = school?.name || "학원 선택";
  byId("select-help").hidden = Boolean(school);
  byId("school-detail").hidden = !school;
  const rows = directors.filter(item => item.school_id === selected);
  byId("directors-empty").hidden = rows.length > 0;
  byId("directors").replaceChildren(...rows.map(directorRow));
  controls();
}

async function refresh(keep) {
  try {
    const data = await owner("list");
    if (!Array.isArray(data.schools) || !Array.isArray(data.directors)) throw new Error("unexpected_response");
    schools = data.schools;
    directors = data.directors;
    selected = schools.some(school => school.id === keep) ? keep : schools[0]?.id || "";
    loadFailed = false;
    listTimestamp = Date.now();
    render();
  } catch (error) {
    loadFailed = true;
    throw error;
  }
}

function confirmChange(title, body, onAccept) {
  confirmAction = onAccept;
  byId("confirm-title").textContent = title;
  byId("confirm-body").textContent = body;
  byId("accept-confirm").textContent = title;
  byId("confirm-dialog").showModal();
}

function setLoginMode(first) {
  firstLogin = first;
  mailAddress = "";
  byId("login-form").hidden = false;
  byId("verify-form").hidden = true;
  byId("existing-email").hidden = !first;
  byId("resume-email").hidden = !pendingMail();
  byId("switch-login").textContent = first ? "로그인으로 돌아가기" : "대표 계정 처음 연결";
  byId("login-title").textContent = first ? "대표 계정 처음 연결" : "본사 운영자 로그인";
  byId("login-help").textContent = first ? "본사에서 승인한 이메일과 사용할 비밀번호를 입력하고 이메일을 확인하세요." : "등록된 운영자 계정으로 학원과 원장님 연결 권한을 관리하세요.";
  byId("login-submit").textContent = first ? "확인 메일 받기" : "로그인";
  byId("password").autocomplete = first ? "new-password" : "current-password";
  byId("password").minLength = first ? 8 : 1;
  byId("password").value = "";
  byId("email-proof").value = "";
  updateMailControls();
}

function showVerification(email, type) {
  firstLogin = true;
  mailAddress = email;
  mailType = type;
  byId("login-title").textContent = "이메일 본인 확인";
  byId("login-help").textContent = "메일의 확인 링크를 여세요. localhost:3000 연결 오류가 뜨면 그 탭의 주소를 통째로 복사해 여기에 붙여 넣으세요. 메일의 인증번호나 열지 않은 확인 링크도 사용할 수 있습니다.";
  byId("login-form").hidden = true;
  byId("existing-email").hidden = true;
  byId("resume-email").hidden = true;
  byId("verify-form").hidden = false;
  byId("switch-login").textContent = "비밀번호로 로그인";
  byId("password").value = "";
  byId("email-proof").value = "";
  updateMailControls();
}

async function openWorkspace(data) {
  session = readSession(data);
  try {
    await refresh();
  } catch (error) {
    if (session) lock(friendly(error));
    return;
  }
  byId("login").hidden = true;
  byId("workspace").hidden = false;
  byId("logout").hidden = false;
  byId("main-title").focus();
}

function pendingMail() {
  try {
    const record = JSON.parse(localStorage.getItem(verificationKey));
    if (record && Number.isFinite(record.until) && Date.now() < record.until &&
        typeof record.email === "string" && record.email.length > 0 &&
        ["signup", "email"].includes(record.type) && /^[a-f0-9]{72}$/.test(record.verifier)) return record;
    localStorage.removeItem(verificationKey);
  } catch { /* Typed verification also works with browser storage disabled. */ }
  return null;
}

function clearMail() {
  try { localStorage.removeItem(verificationKey); } catch { /* Storage may be disabled. */ }
}

async function requestMail(email, password) {
  if (Date.now() < nextMailRequest) { updateMailControls(); return; }
  setMailCooldown(Date.now() + 60000);
  notice("login-message");
  const verifier = Array.from(crypto.getRandomValues(new Uint8Array(36)), byte => byte.toString(16).padStart(2,"0")).join("");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"");
  const type = password ? "signup" : "email";
  const path = password ? "signup" : "otp";
  const fields = password ? {email, password} : {email, create_user: false};
  const redirect = "https://ksyunsai.github.io/schooltap/hq/";
  // Access and refresh tokens always remain in memory. S256's short-lived verifier
  // bridges this browser's tabs when the user opens the email in a new tab.
  const record = {verifier, email, type, until: Date.now() + 30 * 60 * 1000};
  let response;
  try {
    response = await request("/auth/v1/" + path + "?redirect_to=" + encodeURIComponent(redirect), {
      ...fields, code_challenge: challenge, code_challenge_method: "s256"
    });
  } catch (error) {
    if (error.status === 429) {
      setMailCooldown(Number.isFinite(error.retryAt) ? error.retryAt : Date.now() + 60000);
      notice("login-message", "서버가 메일 발송을 제한해 이번 메일은 발송되지 않았습니다. 이미 본사에 연결한 계정은 비밀번호로 로그인하세요.", true);
    } else {
      notice("login-message", friendly(error), true);
    }
    return;
  }
  try { localStorage.setItem(verificationKey, JSON.stringify(record)); } catch { /* Manual verification remains available. */ }
  showVerification(email, type);
  notice("login-message", response?.access_token
    ? "계정이 준비됐습니다. 본인 확인을 위해 아래의 ‘새 인증 메일 받기’를 눌러 주세요."
    : "인증 메일을 요청했습니다. 스팸함도 확인하고 가장 최근 메일을 사용해 주세요.");
}

function verificationBody(raw) {
  if (/^[0-9]{6,10}$/.test(raw)) return {email: mailAddress, token: raw, type: mailType};
  let url;
  try { url = new URL(raw); } catch { /* Report the same input guidance for malformed links. */ }
  if (url?.origin === project && url.pathname === "/auth/v1/verify" && !url.username && !url.password && !url.hash) {
    const type = url.searchParams.get("type");
    const hash = url.searchParams.get("token") || url.searchParams.get("token_hash") || "";
    if (["signup", "magiclink", "email"].includes(type) && /^(?:pkce_)?[A-Za-z0-9_-]{32,180}$/.test(hash)) return {token_hash:hash, type};
  }
  return null;
}

function loopbackCode(raw) {
  let url;
  try { url = new URL(raw); } catch { return null; }
  const code = url.searchParams.get("code");
  if (url.origin !== "http://localhost:3000" || url.pathname !== "/" ||
      url.username || url.password || url.hash || url.searchParams.size !== 1 ||
      !code || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(code)) return null;
  return code;
}

async function exchangeMailCode(code) {
  const pending = pendingMail();
  if (!pending || (mailAddress && pending.email !== mailAddress)) {
    setLoginMode(true);
    notice("login-message", "같은 브라우저에서 요청한 인증 정보가 없습니다. 이메일을 입력한 뒤 ‘기존 계정으로 인증 메일 받기’를 눌러 주세요.", true);
    return;
  }
  showVerification(pending.email, pending.type);
  const data = await request("/auth/v1/token?grant_type=pkce", {auth_code: code, code_verifier: pending.verifier});
  await finishMail(data, pending.email);
}

async function finishMail(data, email) {
  if (!email || data?.user?.email?.toLowerCase() !== email.toLowerCase()) throw new RequestError(400, "invalid");
  clearMail();
  byId("email").value = email;
  byId("email-proof").value = "";
  await openWorkspace(data);
}

byId("switch-login").addEventListener("click", () => {
  setLoginMode(!firstLogin);
  notice("login-message");
  byId("email").focus();
});

byId("resume-email").addEventListener("click", () => {
  const pending = pendingMail();
  if (!pending) {
    setLoginMode(true);
    notice("login-message", "인증 요청 시간이 지났습니다. 이메일을 입력하고 기존 계정으로 새 인증 메일을 받아 주세요.", true);
    return;
  }
  showVerification(pending.email, pending.type);
  notice("login-message");
  byId("email-proof").focus();
});

byId("existing-email").addEventListener("click", () => {
  if (!byId("email").reportValidity()) return;
  run(() => requestMail(byId("email").value.trim(), null));
});
byId("send-email-again").addEventListener("click", () => run(() => requestMail(mailAddress, null)));
byId("verify-form").addEventListener("submit", event => {
  event.preventDefault();
  const raw = byId("email-proof").value.trim();
  const code = loopbackCode(raw);
  const body = code ? null : verificationBody(raw);
  if (!code && !body) { notice("login-message", "메일의 인증번호·원본 인증 링크 전체 또는 localhost:3000 오류 탭의 주소 전체를 입력해 주세요.", true); return; }
  byId("email-proof").value = "";
  run(async () => {
    notice("login-message");
    try {
      if (code) { await exchangeMailCode(code); return; }
      const data = await request("/auth/v1/verify", body);
      await finishMail(data, mailAddress);
    } catch (error) {
      notice("login-message", verificationMessage(error), true);
    }
  });
});

byId("login-form").addEventListener("submit", event => {
  event.preventDefault();
  const email = byId("email").value.trim();
  const password = byId("password").value;
  run(async () => {
    notice("login-message");
    if (firstLogin) {
      await requestMail(email, password);
      return;
    }
    let data;
    try {
      data = await request("/auth/v1/token?grant_type=password", {email, password});
    } catch (error) {
      const message = [400, 401, 403].includes(error.status) ? "이메일과 비밀번호를 확인해 주세요." : friendly(error);
      lock(message);
      return;
    }
    byId("password").value = "";
    await openWorkspace(data);
    if (session && pendingMail()?.email.toLowerCase() === email.toLowerCase()) clearMail();
  });
});

byId("logout").addEventListener("click", () => run(async () => {
  const token = session?.access;
  clearMail();
  lock();
  if (token) {
    try { await request("/auth/v1/logout?scope=local", {}, token); }
    catch { notice("login-message", "이 화면에서 로그아웃했습니다. 서버의 세션 종료 응답은 확인하지 못했습니다."); }
  }
  byId("email").focus();
}));

byId("refresh").addEventListener("click", () => run(async () => {
  await refresh(selected);
  notice("workspace-message", "최신 연결 상태를 불러왔습니다.");
}));

byId("show-school").addEventListener("click", () => {
  byId("school-name").value = "";
  notice("school-error");
  byId("school-dialog").showModal();
  byId("school-name").focus();
});
byId("close-school").addEventListener("click", () => byId("school-dialog").close());
byId("school-form").addEventListener("submit", event => {
  event.preventDefault();
  const name = byId("school-name").value.trim();
  if (!name) { notice("school-error", "학원 이름을 입력해 주세요.", true); return; }
  run(async () => {
    let created;
    try {
      created = await owner("create_school", {name});
    } catch (error) {
      if (session) notice("school-error", friendly(error, "같은 이름으로 등록된 학원이 있습니다."), true);
      return;
    }
    byId("school-dialog").close();
    byId("director-label").value = "";
    await refresh(created.school.id);
    notice("workspace-message", name + " 학원을 등록했습니다.");
  });
});

byId("issue-form").addEventListener("submit", event => {
  event.preventDefault();
  const label = byId("director-label").value.trim();
  const academy = schools.find(item => item.id === selected);
  if (!label || !academy) { notice("workspace-message", "학원과 원장님 식별명을 확인해 주세요.", true); return; }
  const issue = async () => {
    let result;
    try {
      result = await owner("issue_admin", {school_id: academy.id, label});
    } catch (error) {
      if (session) notice("workspace-message", friendly(error, "같은 원장님에게 연결된 권한이 있는지 내역을 확인해 주세요."), true);
      return;
    }
    if (!/^[A-Z0-9]{4}$/.test(result.code) || !Number.isFinite(Date.parse(result.expires_at))) throw new Error("unexpected_response");
    byId("code-owner").textContent = academy.name + " · " + label;
    byId("issued-code").textContent = result.code;
    byId("code-expiry").textContent = dateText(result.expires_at) + "까지 사용";
    codeExpiry = Date.parse(result.expires_at);
    byId("director-label").value = "";
    byId("code-dialog").showModal();
    await refresh(academy.id);
    notice("workspace-message", "원장님 연결코드를 발급했습니다.");
  };
  const pending = directors.find(item => item.school_id === academy.id &&
    item.label === label && effectiveStatus(item) === "pending");
  if (pending) confirmChange("코드 재발급", label + " 원장님이 아직 사용하지 않은 기존 코드를 취소하고 새 코드를 발급합니다.", issue);
  else run(issue);
});

byId("back-confirm").addEventListener("click", () => byId("confirm-dialog").close());
byId("confirm-dialog").addEventListener("close", () => { confirmAction = null; });
byId("accept-confirm").addEventListener("click", () => {
  const action = confirmAction;
  byId("confirm-dialog").close();
  if (action) run(action);
});
byId("close-code").addEventListener("click", () => byId("code-dialog").close());
byId("code-dialog").addEventListener("close", dismissCode);
byId("copy-code").addEventListener("click", async () => {
  if (!codeExpiry || codeExpiry <= Date.now()) return;
  try {
    await navigator.clipboard.writeText(byId("issued-code").textContent);
    byId("copy-status").textContent = "코드를 복사했습니다.";
  } catch {
    byId("copy-status").textContent = "코드를 선택해 복사해 주세요.";
  }
});

setInterval(() => {
  if (!session && !byId("login").hidden) updateMailControls();
  if (codeExpiry && codeExpiry <= Date.now()) {
    byId("code-dialog").close();
    notice("workspace-message", "표시 중이던 코드가 만료됐습니다. 새 코드를 발급할 수 있습니다.");
  }
  if (!session || busy || byId("workspace").hidden) return;
  if (directors.some(item => item.status === "pending" && Date.parse(item.expires_at) > listTimestamp && Date.parse(item.expires_at) <= Date.now())) {
    listTimestamp = Date.now();
    render();
  }
}, 1000);

window.addEventListener("pagehide", () => { pageGeneration++; lock(); });
window.addEventListener("storage", event => {
  if (event.key === sendCooldownKey) {
    nextMailRequest = Number(event.newValue) || 0;
    updateMailControls();
  }
});
function resumeVerification() {
  const pending = pendingMail();
  if (pending) {
    byId("email").value = pending.email;
    if (passwordLoginRequested) setLoginMode(false);
    else showVerification(pending.email, pending.type);
  }
}
window.addEventListener("pageshow", event => { if (event.persisted) resumeVerification(); });
if (callback && /^[a-zA-Z0-9_-]{16,160}$/.test(callback)) {
  run(async () => {
    try { await exchangeMailCode(callback); }
    catch (error) {
      notice("login-message", verificationMessage(error), true);
    }
  });
} else {
  resumeVerification();
}
