// WillAI backend: HTTP routes. Collection, storage, queries and the AI adviser live in lib/.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import * as store from './lib/db.mjs';
import { collect, isCollecting, liveSearch, isLiveCached } from './lib/collect.mjs';
import * as Q from './lib/queries.mjs';
import { advise } from './lib/advise.mjs';
import { recommend } from './lib/recommend.mjs';
import * as E from './lib/employer.mjs';
import { provider, Anthropic } from './lib/llm.mjs';
import { cleanField, filtersFrom, cleanProfile } from './lib/params.mjs';
import { hit, limit, ipOf } from './lib/limits.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = +process.env.PORT || 8787;
const HOST = process.env.HOST || '127.0.0.1';
const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'willai-564c9';
const ALLOWED_ORIGINS = new Set((process.env.ALLOWED_ORIGINS || `https://${FIREBASE_PROJECT_ID}.web.app,https://${FIREBASE_PROJECT_ID}.firebaseapp.com,http://localhost:8787,http://127.0.0.1:8787`).split(',').map(s => s.trim()));
const REFRESH_MS = 6 * 3600e3;

/* ---------------- request helpers ---------------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png', '.webp': 'image/webp', '.txt': 'text/plain' };
const SEC = {
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self' https://www.gstatic.com https://apis.google.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    "img-src 'self' data: https://*.googleusercontent.com",
    "connect-src 'self' https://*.googleapis.com https://*.firebaseio.com https://*.onrender.com",
    `frame-src https://${FIREBASE_PROJECT_ID}.firebaseapp.com https://accounts.google.com https://apis.google.com`,
    "frame-ancestors 'none'", "base-uri 'self'", "form-action 'self'",
  ].join('; '),
  'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin', 'x-frame-options': 'DENY',
};
const send = (res, code, body, type = 'application/json') => { res.writeHead(code, { 'content-type': type, ...SEC, ...(res.cors || {}) }); res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)); };
async function readBody(req, limit = 16384) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > limit) throw Object.assign(new Error('Request too large'), { status: 413 }); chunks.push(c); }
  const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw Object.assign(new Error('Bad request.'), { status: 400 });   // null, 42, [] …
  return v;
}

const JWKS = createRemoteJWKSet(new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'));
async function userFrom(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!m) return null;
  try {
    const { payload } = await jwtVerify(m[1], JWKS, { issuer: `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`, audience: FIREBASE_PROJECT_ID });
    return payload.sub ? { uid: payload.sub, email: payload.email, verified: !!payload.email_verified, token: m[1] } : null;
  } catch { return null; }
}
const N = (k, d) => Number(process.env[k] || d);

// The account's role, read from Firestore with the person's own ID token (so the security rules apply). Cached for 10 minutes.
const ROLES = new Map();
async function roleOf(u) {
  const c = ROLES.get(u.uid);
  if (c && Date.now() - c.t < 600e3) return c.v;
  const r = await fetch(`https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/users/${encodeURIComponent(u.uid)}?mask.fieldPaths=role`,
    { headers: { authorization: `Bearer ${u.token}` }, signal: AbortSignal.timeout(5000) }).catch(() => null);
  if (!r?.ok) return null;                                    // not cached: a Firestore hiccup should not lock anyone out for 10 minutes
  const v = (await r.json().catch(() => ({}))).fields?.role?.stringValue || null;
  ROLES.set(u.uid, { t: Date.now(), v });
  if (ROLES.size > 5000) ROLES.delete(ROLES.keys().next().value);
  return v;
}

const need = async req => { const u = await userFrom(req); if (!u) throw Object.assign(new Error('Sign in first.'), { status: 401 }); return u; };
const withTimeout = (p, ms) => Promise.race([p, new Promise(r => setTimeout(r, ms))]);

const HEALTH = { v: null, t: 0, p: null };

/* ---------------- routes ---------------- */
const routes = {
  // Render restarts the server when this is slow, so it answers from a 60-second cache and never waits more than 3 s on the database.
  'GET /api/health': async () => {
    if (!HEALTH.v || Date.now() - HEALTH.t > 60e3) {
      HEALTH.p ||= Promise.all([store.sizeInfo(), store.lastRun()]).then(([size, run]) => {
        HEALTH.v = { postings: size.active, archived: size.stale + size.closed, bytes: size.bytes, collectedAt: run?.started_at || null }; HEALTH.t = Date.now();
      }).catch(e => console.warn('[health]', e.message)).finally(() => { HEALTH.p = null; });
      await Promise.race([HEALTH.p, new Promise(r => setTimeout(r, 3000))]);
    }
    return { ok: true, ...(HEALTH.v || { postings: null }), db: store.db().kind, collecting: isCollecting(), ai: provider() };
  },
  'GET /api/trends': () => Q.trends(),
  'GET /api/jobs': async (req, url) => {
    const f = filtersFrom(url.searchParams), page = Math.max(1, Math.min(100, +url.searchParams.get('page') || 1));
    // A new keyword calls outside job sites (with their own quotas) and writes to the store, so only signed-in people trigger it,
    // within per-person, per-address and site-wide hourly limits. Everyone else searches what is already collected.
    if (f.q && page === 1) {
      let go = isLiveCached(f.q);
      if (!go) {
        const u = await userFrom(req);
        go = !!u && await hit('live:u:' + u.uid, N('LIVE_PER_HOUR_USER', 40)) && await hit('live:ip:' + ipOf(req), N('LIVE_PER_HOUR_IP', 60))
          && await hit('live:all', N('LIVE_PER_HOUR_TOTAL', 300));
      }
      if (go) await withTimeout(liveSearch(f.q).catch(() => []), 6000);
    }
    const [r, facets, t] = await Promise.all([Q.search(f, { page }), url.searchParams.get('facets') === '1' ? Q.cached('facets:' + JSON.stringify(f), 120e3, () => Q.facets(f)) : null, Q.trends()]);
    return { ...r, q: f.q, facets, collectedAt: t.collectedAt };
  },
  'GET /api/job': async (req, url) => {
    const j = await Q.job(cleanField(url.searchParams.get('id'), 300));
    if (!j) throw Object.assign(new Error('This job is no longer in our listings.'), { status: 404 });
    return { job: j, similar: await Q.similar(j) };
  },
  'GET /api/market': (req, url) => Q.market(cleanField(url.searchParams.get('q'), 80)),
  'GET /api/graph': () => Q.graph(),
  'GET /api/suggest': (req, url) => Q.suggest(cleanField(url.searchParams.get('q'), 60)),
  'POST /api/refresh': async req => {
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) throw Object.assign(new Error('local only'), { status: 403 });
    const run = await collect(); Q.clearCache(); return { ok: true, total: run.total };
  },
  'POST /api/recommend': async req => {
    await limit('rec:ip:' + ipOf(req), N('RECOMMEND_PER_HOUR_IP', 120), 'Too many requests. Try again in a little while.');
    const b = await readBody(req, 32768);
    const avoid = {};
    for (const [k, v] of Object.entries(b.avoid || {}).slice(0, 40)) avoid[cleanField(k, 40)] = Math.min(20, +v || 0);
    return recommend(cleanProfile(b.profile || {}), { limit: Math.max(1, Math.min(50, +b.limit || 20)), avoid });
  },
  'POST /api/jobs/report': async req => {
    const u = await need(req);
    await limit('report:u:' + u.uid, 30, 'Too many reports this hour.');
    await limit('report:ip:' + ipOf(req), 60, 'Too many reports this hour.');
    const r = await E.reportJob(u, await readBody(req)); Q.clearCache(); return r;
  },
  'GET /api/employer/jobs': async req => ({ items: await E.myPosts((await need(req)).uid) }),
  'POST /api/employer/jobs': async req => {
    const u = await need(req);
    if (await roleOf(u) !== 'employer') throw Object.assign(new Error('Switch to an employer account to post jobs.'), { status: 403 });
    await limit('post:ip:' + ipOf(req), N('POSTS_PER_HOUR_IP', 10), 'Too many postings from this network this hour.');
    const r = await E.createPost(u, await readBody(req, 16384)); Q.clearCache(); return r;
  },
  'PATCH /api/employer/jobs': async (req, url) => { await E.setPostStatus((await need(req)).uid, cleanField(url.searchParams.get('id'), 300), url.searchParams.get('status')); Q.clearCache(); return { ok: true }; },
  'DELETE /api/employer/jobs': async (req, url) => { await E.deletePost((await need(req)).uid, cleanField(url.searchParams.get('id'), 300)); Q.clearCache(); return { ok: true }; },
  'POST /api/advise': async req => {
    const user = await userFrom(req), ip = ipOf(req);
    // Confirmed accounts get more; anyone else shares the small per-address allowance. Every address is also capped, whatever
    // accounts it signs in with, and a site-wide cap bounds the AI bill if someone spreads requests over many addresses.
    if (user?.verified) await limit('advise:u:' + user.uid, N('ADVISE_PER_HOUR_USER', 12), 'You have reached the hourly limit. Try again in an hour.');
    else await limit('advise:anon:' + ip, N('ADVISE_PER_HOUR', 3), user ? 'Free analyses for this hour are used up. Confirm your email address for more.' : 'Free analyses for this hour are used up. Sign in for more.');
    await limit('advise:ip:' + ip, N('ADVISE_PER_HOUR_IP', 30), 'Too many analyses from this network this hour. Try again later.');
    const profile = cleanProfile(await readBody(req));
    if ((profile.role || profile.target).length < 2) throw Object.assign(new Error('Tell us your current role, or the role you want.'), { status: 400 });
    await limit('advise:all', N('ADVISE_PER_HOUR_TOTAL', 300), 'WillAI is very busy right now. Please try again in an hour.');
    return advise(profile);
  },
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    const origin = req.headers.origin;
    res.cors = origin && ALLOWED_ORIGINS.has(origin) ? { 'access-control-allow-origin': origin, vary: 'Origin', 'access-control-allow-headers': 'content-type, authorization', 'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS', 'access-control-max-age': '600' } : {};
    if (req.method === 'OPTIONS') { res.writeHead(204, res.cors); return res.end(); }
    const handler = routes[`${req.method} ${url.pathname}`];
    if (handler) return send(res, 200, await handler(req, url));
    if (url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Not found' });
    // static files (local dev; production frontend is on Firebase Hosting)
    let p;
    try { p = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname); } catch { return send(res, 400, 'bad path', 'text/plain'); }   // e.g. "/%E0%A4%A"
    const file = path.join(HERE, 'public', path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(path.join(HERE, 'public'))) return send(res, 403, 'forbidden', 'text/plain');
    const data = await fs.readFile(file).catch(() => null);
    if (!data) return send(res, 404, 'not found', 'text/plain');
    return send(res, 200, data, MIME[path.extname(file)] || 'application/octet-stream');
  } catch (e) {
    let status = e.status && e.status < 600 ? e.status : 500, msg = e.message;
    if (e instanceof Anthropic.AuthenticationError) { status = 503; msg = 'The AI adviser is not configured on this server.'; }
    else if (e instanceof Anthropic.RateLimitError) { status = 503; msg = 'The AI adviser is busy. Please retry in a minute.'; }
    else if (e instanceof Anthropic.APIError) { status = 502; msg = 'The AI adviser had a problem. Please retry.'; }
    else if (e instanceof SyntaxError) { status = 400; msg = 'Bad request.'; }
    else if (!e.status) { status = 500; msg = 'Something went wrong on the server.'; }   // never leak internals
    console.error('[error]', req.method, url.pathname, e.message);
    send(res, status, { error: msg });
  }
});

/* ---------------- boot ---------------- */
await store.open();
const refresh = () => collect().then(() => Q.clearCache()).catch(e => console.error('[collect]', e));
const last = await store.lastRun(), tried = await store.lastAttempt();
console.log(`[db] ${store.db().kind}; last collection ${last?.started_at ? new Date(last.started_at).toISOString() : 'never'}`
  + (tried && tried.took_ms == null ? `; an unfinished run started ${new Date(tried.started_at).toISOString()}` : ''));
// Judged by the last attempt, so a run that crashed the server is not restarted on every boot.
if (!tried || Date.now() - new Date(tried.started_at).getTime() > REFRESH_MS) refresh();
setInterval(refresh, REFRESH_MS).unref();
server.listen(PORT, HOST, () => console.log(`WillAI → http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`));
