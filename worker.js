// Park Log alerts: a small Cloudflare Worker.
// It checks ThemeParks.wiki every minute for the alerts you set in the app
// and sends a push notification to your phone, even when the app is closed.
//
// Needs: a KV namespace bound to this Worker with the variable name STORE,
// and a Cron Trigger of "* * * * *" (every minute). No keys to copy by hand:
// the Worker creates its own notification keys the first time the app asks.

const API = "https://api.themeparks.wiki/v1";
const PUSH_HOSTS = ["web.push.apple.com", "push.apple.com", "fcm.googleapis.com", "updates.push.services.mozilla.com", "notify.windows.com"];
const enc = new TextEncoder();

const b64u = (buf) => {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const unb64u = (s) => {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const b = atob(s), o = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) o[i] = b.charCodeAt(i);
  return o;
};
const cat = (...parts) => {
  const arrs = parts.map((p) => (p instanceof Uint8Array ? p : typeof p === "string" ? enc.encode(p) : new Uint8Array(p)));
  const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
};
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: cat(info) }, k, len * 8));
}
async function sha256hex(s) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}

// Web Push payload encryption (RFC 8291, aes128gcm). `t` is only used by tests.
async function encryptPayload(sub, plain, t) {
  const uaPub = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const as = (t && t.asKeys) || (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]));
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", as.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, as.privateKey, 256));
  const prkKey = await hkdf(auth, ecdh, cat("WebPush: info\0", uaPub, asPub), 32);
  const salt = (t && t.salt) || crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, prkKey, "Content-Encoding: aes128gcm\0", 16);
  const nonce = await hkdf(salt, prkKey, "Content-Encoding: nonce\0", 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, cat(plain, new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 0x10, 0]); // record size 4096
  return cat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}

async function vapid(env, origin) {
  let v = await env.STORE.get("vapid", "json");
  if (!v) {
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
    v = {
      pub: b64u(await crypto.subtle.exportKey("raw", kp.publicKey)),
      jwk: await crypto.subtle.exportKey("jwk", kp.privateKey),
      sub: origin || "https://localhost",
    };
    await env.STORE.put("vapid", JSON.stringify(v));
  } else if (origin && v.sub !== origin) {
    v.sub = origin;
    await env.STORE.put("vapid", JSON.stringify(v));
  }
  return v;
}
async function vapidHeader(endpoint, v) {
  const key = await crypto.subtle.importKey("jwk", v.jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const head = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: v.sub })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(head + "." + claims));
  return "vapid t=" + head + "." + claims + "." + b64u(sig) + ", k=" + v.pub;
}
async function sendPush(sub, payload, v) {
  try {
    const body = await encryptPayload(sub, enc.encode(JSON.stringify(payload)));
    const res = await fetch(sub.endpoint, {
      method: "POST",
      headers: { Authorization: await vapidHeader(sub.endpoint, v), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "600", Urgency: "high" },
      body,
      signal: AbortSignal.timeout(8000),
    });
    if (res.status >= 200 && res.status < 300) return { ok: true };
    if (res.status === 404 || res.status === 410) return { gone: true };
    return { ok: false, err: "The phone’s push service answered " + res.status + "." };
  } catch (e) {
    return { ok: false, err: "Couldn’t reach the phone’s push service." };
  }
}

const okEndpoint = (e) => {
  try {
    const u = new URL(e);
    return u.protocol === "https:" && PUSH_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith("." + h));
  } catch { return false; }
};
const load = async (env) => (await env.STORE.get("db", "json")) || { subs: {} };
const save = (env, db) => env.STORE.put("db", JSON.stringify(db));
const cors = () => ({ "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type" });
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors(), "Content-Type": "application/json" } });
const cleanAlert = (a) => {
  if (!a || typeof a.pid !== "string" || typeof a.id !== "string" || !Number.isInteger(a.max) || a.max < 0 || a.max > 180) return null;
  return { pid: a.pid.slice(0, 80), id: a.id.slice(0, 80), name: String(a.name || "").slice(0, 80), park: String(a.park || "").slice(0, 80), max: a.max };
};
const same = (a, b) => a.pid === b.pid && a.id === b.id && a.max === b.max;

async function handleSync(req, env) {
  const body = await req.json();
  const sub = body && body.sub;
  if (!sub || !okEndpoint(sub.endpoint) || !sub.keys || typeof sub.keys.p256dh !== "string" || typeof sub.keys.auth !== "string") return json({ error: "That doesn’t look like a phone notification subscription." }, 400);
  const id = (await sha256hex(sub.endpoint)).slice(0, 32);
  const db = await load(env);
  db.subs = db.subs || {};
  if (!db.subs[id] && Object.keys(db.subs).length >= 20) return json({ error: "Too many devices are registered on this server." }, 429);
  const cur = db.subs[id] || { fired: [], alerts: [], err: "" };
  const fired = cur.fired || [];
  const incoming = (Array.isArray(body.alerts) ? body.alerts : []).slice(0, 30).map(cleanAlert).filter(Boolean);
  const alerts = incoming.filter((a) => !fired.some((f) => same(f, a)));
  db.subs[id] = { sub: { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } }, alerts, fired: [], t: Date.now(), err: cur.err || "" };
  await save(env, db);
  return json({ ok: true, fired, watching: alerts.length, lastError: cur.err || "" });
}

async function run(env) {
  const db = await load(env);
  const subs = db.subs || {};
  const parks = [...new Set(Object.values(subs).flatMap((s) => (s.alerts || []).map((a) => a.pid)))].slice(0, 25);
  if (!parks.length) return;
  const live = {};
  await Promise.all(parks.map(async (pid) => {
    try {
      const r = await fetch(API + "/entity/" + encodeURIComponent(pid) + "/live", { signal: AbortSignal.timeout(8000) });
      if (!r.ok) return;
      const j = await r.json();
      live[pid] = Object.fromEntries((j.liveData || []).filter((e) => e && e.entityType === "ATTRACTION").map((e) => [e.id, e]));
    } catch {}
  }));
  const hits = [];
  for (const [sid, s] of Object.entries(subs)) {
    for (const a of s.alerts || []) {
      const e = live[a.pid] && live[a.pid][a.id];
      if (!e) continue;
      const w = e.queue && e.queue.STANDBY && typeof e.queue.STANDBY.waitTime === "number" ? e.queue.STANDBY.waitTime : null;
      if (String(e.status || "").toUpperCase() === "OPERATING" && w !== null && w <= a.max) hits.push({ sid, a, w });
    }
  }
  if (!hits.length) return;
  const v = await vapid(env);
  const results = [];
  for (const h of hits.slice(0, 20)) {
    const r = await sendPush(subs[h.sid].sub, {
      title: h.a.name + ": " + h.w + " min",
      body: "The wait is now " + h.w + " min at " + h.a.park + " (your alert: " + h.a.max + " min or less).",
      tag: "qt-" + h.a.pid + "-" + h.a.id,
      url: "./",
    }, v);
    results.push({ ...h, r });
  }
  const db2 = await load(env);
  for (const x of results) {
    const s = db2.subs && db2.subs[x.sid];
    if (!s) continue;
    if (x.r.gone) { delete db2.subs[x.sid]; continue; }
    if (x.r.ok) {
      s.alerts = (s.alerts || []).filter((a) => !same(a, x.a));
      s.fired = (s.fired || []).concat({ pid: x.a.pid, id: x.a.id, max: x.a.max, wait: x.w, at: Date.now() }).slice(-30);
      s.err = "";
    } else s.err = x.r.err;
  }
  await save(env, db2);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() });
    try {
      if (url.pathname === "/vapid") return json({ key: (await vapid(env, url.origin)).pub });
      if (url.pathname === "/sync" && req.method === "POST") return await handleSync(req, env);
      if (url.pathname === "/unsubscribe" && req.method === "POST") {
        const b = await req.json();
        const id = (await sha256hex(String(b.endpoint || ""))).slice(0, 32);
        const db = await load(env);
        if (db.subs && db.subs[id]) { delete db.subs[id]; await save(env, db); }
        return json({ ok: true });
      }
      return json({ ok: true, service: "park-log-alerts" });
    } catch (e) {
      return json({ error: String((e && e.message) || e) }, 500);
    }
  },
  async scheduled(event, env, ctx) { ctx.waitUntil(run(env)); },
  _test: { encryptPayload, vapidHeader, run, b64u, unb64u },
};
