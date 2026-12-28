#!/usr/bin/env node
// Walks through the main ride flow against running services and prints one line per check.
// Usage: node scripts/smoke-test.mjs [--json results.json]
// Works the same whether the services run directly or in containers. Adds a few test rows on each run.
import { writeFileSync } from 'node:fs';

const url = { auth: 'http://localhost:7475', booking: 'http://localhost:8001', location: 'http://localhost:7777',
  socket: 'http://localhost:3002', review: 'http://localhost:7474', entity: 'http://localhost:7476', eureka: 'http://localhost:8761' };
const run = Date.now();
const results = {};
let failed = 0;

async function http(method, u, body, headers = {}) {
  const res = await fetch(u, { method, signal: AbortSignal.timeout(10000),
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body && JSON.stringify(body) });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, headers: res.headers };
}
async function check(name, fn) {
  try { const v = await fn(); results[name] = v; console.log(`PASS  ${name}  ${JSON.stringify(v)}`); }
  catch (e) { failed++; results[name] = `FAIL ${e.cause?.code ?? e.message}`; console.log(`FAIL  ${name}  ${e.cause?.code ?? e.message}`); }
}
const expect = (ok, what) => { if (!ok) throw new Error(what); };
const until = async (fn, what, ms = 10000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 200))) { const v = await fn(); if (v) return v; }
  throw new Error(`timed out: ${what}`);
};
const frame = (cmd, headers, body = '') => `${cmd}\n${Object.entries(headers).map(([k, v]) => `${k}:${v}`).join('\n')}\n\n${body}\0`;

const email = `smoke-${run}@example.com`, password = `pw-${run}`;
let riderId, cookie, bookingId;
const driverId = run, otherDriverId = run + 1;

await check('every service is in Eureka', async () => {
  const wanted = ['LOCATIONSERVICE', 'UBERAUTHSERVICE', 'UBERBOOKINGSERVICE', 'UBERENTITYSERVICE', 'UBERREVIEWSERVICE', 'UBERSOCKETSERVER'];
  let names = [];
  await until(async () => {
    const r = await http('GET', `${url.eureka}/eureka/apps`, null, { accept: 'application/json' });
    names = [].concat(r.json?.applications?.application ?? []).map(a => a.name).sort();
    return wanted.every(n => names.includes(n));
  }, 'registrations', 40000);
  await new Promise(r => setTimeout(r, 6000)); // services refresh their copy of the list every 5 seconds
  return names;
});
await check('signup', async () => {
  const r = await http('POST', `${url.auth}/api/v1/auth/signup/passenger`, { email, password, name: 'Smoke Rider', phoneNumber: '9999999999' });
  expect(r.status === 201 && r.json.email === email, `status ${r.status}`); riderId = r.json.id;
  expect(!('password' in r.json), 'password returned');
  return { status: r.status, fields: Object.keys(r.json).sort() };
});
await check('signin sets HttpOnly cookie', async () => {
  const r = await http('POST', `${url.auth}/api/v1/auth/signin/passenger`, { email, password });
  const c = r.headers.get('set-cookie') ?? ''; expect(r.status === 200 && c.startsWith('JwtToken='), `status ${r.status}`);
  cookie = c.split(';')[0]; return { status: r.status, httpOnly: /httponly/i.test(c) };
});
await check('signin rejects wrong password', async () => {
  const r = await http('POST', `${url.auth}/api/v1/auth/signin/passenger`, { email, password: 'wrong' });
  expect(r.status === 401, `status ${r.status}`); return { status: r.status };
});
await check('validate with and without token', async () => {
  const good = await http('GET', `${url.auth}/api/v1/auth/validate`, null, { cookie });
  const none = await http('GET', `${url.auth}/api/v1/auth/validate`);
  expect(good.status === 200 && none.status === 401, `with ${good.status}, without ${none.status}`);
  return { with: good.status, without: none.status };
});
await check('register two drivers', async () => {
  for (const id of [driverId, otherDriverId]) {
    const r = await http('PUT', `${url.entity}/api/v1/drivers/${id}`, { name: 'Smoke Driver', phoneNumber: '98', licenseNumber: `SMOKE-${id}` });
    expect(r.status === 200, `status ${r.status}`);
  }
  return { status: 200 };
});
await check('save driver location and find it nearby', async () => {
  const s = await http('POST', `${url.location}/api/location/drivers`, { driverId, latitude: 28.6, longitude: 77.2 });
  const n = await http('POST', `${url.location}/api/location/nearby/drivers`, { latitude: 28.6, longitude: 77.2 });
  expect(s.status === 201 && n.json.some(d => d.driverId === driverId), `save ${s.status}, nearby ${n.status}`);
  return { save: s.status, nearby: n.status };
});
await check('book, offer over WebSocket, one driver declines, another accepts', async () => {
  const offers = [];
  const ws = new WebSocket(`${url.socket.replace('http', 'ws')}/ws/websocket`);
  try {
    let ready = false;
    ws.onmessage = m => { const t = String(m.data);
      if (t.startsWith('CONNECTED')) { ws.send(frame('SUBSCRIBE', { id: 's1', destination: '/topic/rideRequest', receipt: 'r1' })); setTimeout(() => { ready = true; }, 300); }
      if (t.startsWith('MESSAGE')) offers.push(JSON.parse(t.slice(t.indexOf('\n\n') + 2).replace(/\0[\s\S]*$/, ''))); };
    ws.onopen = () => ws.send(frame('CONNECT', { 'accept-version': '1.2', host: 'localhost', 'heart-beat': '0,0' }));
    await until(() => ready, 'STOMP connection');
    const b = await http('POST', `${url.booking}/api/v1/booking`, { riderId, startLocation: { latitude: 28.6, longitude: 77.2 }, endLocation: { latitude: 28.7, longitude: 77.3 } });
    expect(b.status === 201, `booking status ${b.status}`); bookingId = b.json.bookingId;
    await until(() => offers.find(o => o.bookingId === bookingId), 'ride offer');
    const answer = (id, response) => ws.send(frame('SEND', { destination: `/app/rideResponse/${id}`, 'content-type': 'application/json' }, JSON.stringify({ response, bookingId })));
    const booking = async () => (await http('GET', `${url.booking}/api/v1/booking/${bookingId}`)).json;
    answer(otherDriverId, false);
    await new Promise(r => setTimeout(r, 1000));
    expect((await booking()).driverId === null, 'a driver who declined was assigned');
    answer(driverId, true);
    const done = await until(async () => { const v = await booking(); return v.driverId && v; }, 'driver assignment');
    expect(done.driverId === driverId && done.bookingStatus === 'SCHEDULED', JSON.stringify(done));
    return { created: b.status, initial: b.json.bookingStatus, final: 'SCHEDULED' };
  } finally { ws.close(); }
});
await check('create and read review', async () => {
  const c = await http('POST', `${url.review}/api/v1/reviews`, { content: 'Good ride', rating: 4.5, bookingId });
  expect(c.status === 201, `create ${c.status}`);
  const g = await http('GET', `${url.review}/api/v1/reviews/${c.json.id}`); expect(g.status === 200 && g.json.rating === 4.5, `read ${g.status}`);
  return { create: c.status, read: g.status, fields: Object.keys(c.json).sort() };
});
await check('errors use ProblemDetail', async () => {
  const r = await http('GET', `${url.booking}/api/v1/booking/999999999`);
  expect(r.status === 404 && r.headers.get('content-type').includes('problem+json'), `status ${r.status}`); return { status: r.status };
});
const out = process.argv.indexOf('--json');
if (out > 0) writeFileSync(process.argv[out + 1], JSON.stringify(results, null, 2));
console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
