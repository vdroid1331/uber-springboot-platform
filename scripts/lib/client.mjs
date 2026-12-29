// Talks to the backend like the web apps do. Used by the scripts in this folder, for local development only.
import { execFileSync } from 'node:child_process';
import { createHmac, randomInt } from 'node:crypto';

export const gateway = 'http://localhost:8080';
const origins = { rider: 'http://localhost:5173', driver: 'http://localhost:5174', admin: 'http://localhost:5175' };
const run = Date.now(), password = `pw-${run}`;
const digits = String(randomInt(1e8)).padStart(8, '0'); // two scripts can start in the same millisecond

export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const expect = (ok, what) => { if (!ok) throw new Error(what); };
export const until = async (fn, what, ms = 15000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) { const v = await fn(); if (v) return v; }
  throw new Error(`timed out: ${what}`);
};

/** Behaves like one browser with one of the web apps open. */
export class Browser {
  cookies = {};
  password = password;
  constructor(app) { this.app = app; }
  async send(method, path, body, headers = {}) {
    const res = await fetch(`${gateway}/${this.app}${path}`, { method, signal: AbortSignal.timeout(20000), body: body instanceof FormData ? body : body && JSON.stringify(body),
      headers: { origin: origins[this.app], cookie: this.cookieHeader(), 'x-csrf-token': this.cookies[`${this.app}_csrf`] ?? '', ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}), ...headers } });
    for (const c of res.headers.getSetCookie()) { const [pair] = c.split(';'), i = pair.indexOf('='); const v = pair.slice(i + 1); if (v) this.cookies[pair.slice(0, i)] = v; else delete this.cookies[pair.slice(0, i)]; }
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json, text, headers: res.headers };
  }
  cookieHeader() { return Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; '); }
  async signUp(name) {
    await this.send('GET', '/api/v1/auth/me'); // sets the CSRF cookie
    this.email = `smoke-${name}-${run}-${digits}@example.com`;
    const r = await this.send('POST', `/api/v1/auth/signup/${this.app === 'driver' ? 'driver' : 'rider'}`,
      { email: this.email, password, name: `Smoke ${name}`, phoneNumber: `+91${digits}${String(Browser.next = (Browser.next ?? 10) + 1)}` });
    expect(r.status === 201, `signup status ${r.status} ${r.text}`); this.id = r.json.id; return r;
  }
  /** Asks for prices, then books with the one for this car. */
  async book(trip, paymentMethod = 'ONLINE', { carType = 'SUV', parcel } = {}) {
    const q = await this.send('POST', '/api/v1/booking/quotes', trip); expect(q.status === 200, `quotes ${q.status} ${q.text}`);
    const quote = q.json.find(x => x.carType === carType); expect(quote, `no price for ${carType}`);
    const b = await this.send('POST', '/api/v1/booking', { quoteId: quote.quoteId, paymentMethod, parcel }); b.quote = quote; return b;
  }
  signIn(pw = this.password) { return this.send('POST', '/api/v1/auth/signin', { email: this.email, password: pw }); }
}

/** STOMP over a WebSocket, with the browser's cookies. */
export async function stomp(browser) {
  const ws = new WebSocket(`${gateway.replace('http', 'ws')}/${browser.app}/ws`, { headers: { cookie: browser.cookieHeader(), origin: origins[browser.app] } });
  const frames = []; let closed = false;
  ws.onmessage = m => frames.push(String(m.data)); ws.onclose = ws.onerror = () => { closed = true; };
  const send = (cmd, headers, body = '') => ws.send(`${cmd}\n${Object.entries(headers).map(([k, v]) => `${k}:${v}`).join('\n')}\n\n${body}\0`);
  ws.onopen = () => send('CONNECT', { 'accept-version': '1.2', host: 'localhost', 'heart-beat': '0,0' });
  await until(() => closed || frames.some(f => f.startsWith('CONNECTED')), 'WebSocket connection');
  return { frames, send, refused: closed, isClosed: () => closed, close: () => ws.close(),
    subscribe: (...queues) => queues.forEach(q => send('SUBSCRIBE', { id: q, destination: `/user/queue/${q}` })),
    say: (destination, body) => send('SEND', { destination: `/app/${destination}`, 'content-type': 'application/json' }, JSON.stringify(body)),
    got: queue => frames.filter(f => f.startsWith('MESSAGE') && f.includes(`destination:/user/queue/${queue}\n`)).map(f => JSON.parse(f.slice(f.indexOf('\n\n') + 2).replace(/\0[\s\S]*$/, ''))) };
}

export const totp = (secret, step = Math.floor(Date.now() / 30000)) => {
  const bits = [...secret].map(c => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', Buffer.from(bits.match(/.{8}/g).map(b => parseInt(b, 2)))).update(counter).digest();
  return String((h.readUInt32BE(h.at(-1) & 15) & 0x7fffffff) % 1e6).padStart(6, '0');
};
/** Test staff can only be made in the database. Their roles are removed again at the end. */
export const sql = (q, database = 'uber_auth') => execFileSync('docker', ['exec', '-i', 'uber-infra-mysql-1', 'sh', '-c', 'MYSQL_PWD=$MYSQL_ROOT_PASSWORD mysql -uroot -N "$1"', 'sh', database], { input: q, encoding: 'utf8' });
const staffIds = [];
/** An account that has not signed in yet, so without a second factor. */
export async function newStaff(role) {
  const signup = new Browser('rider'); await signup.signUp(role.toLowerCase());
  staffIds.push(signup.id);
  sql(`update user_role set role = '${role}' where user_id = ${Number(signup.id)};`);
  return { id: signup.id, email: signup.email, password };
}
export async function staff(role) {
  const b = Object.assign(new Browser('admin'), await newStaff(role));
  await b.send('GET', '/api/v1/auth/me');
  const first = await b.signIn();
  expect(first.json?.next === 'SET_UP_TOTP' && !b.cookies.admin_access, `first step ${first.status} ${first.text}`);
  const done = await b.send('POST', '/api/v1/auth/signin/totp', { challenge: first.json.challenge, code: totp(first.json.totpSecret) });
  expect(done.status === 200 && done.json.recoveryCodes.length === 10 && b.cookies.admin_access, `second step ${done.status} ${done.text}`);
  return b;
}
/** Call this at the end, so that no test account keeps a staff role. */
export function removeStaff(...others) {
  const ids = [...staffIds.splice(0), ...others].map(Number).join();
  if (ids) sql(`delete from user_role where user_id in (${ids}); update user_session set revoked_at = utc_timestamp(6) where user_id in (${ids});`);
}
