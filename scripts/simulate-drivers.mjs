#!/usr/bin/env node
// Drives cars around a city, so the rider app can be tried alone. The drivers accept rides and take them to the end.
// Usage: node scripts/simulate-drivers.mjs [--drivers 5] [--center 28.6139,77.2090] [--radius 3] [--speed 60]
//   --radius in km, --speed in km/h. Stop with Ctrl+C. Only for local development: it reads start and delivery codes from the database.
import { randomBytes, randomInt } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Browser, expect, removeStaff, sleep, sql, staff, stomp, until } from './lib/client.mjs';

const { values: options } = parseArgs({ options: {
  drivers: { type: 'string', default: '5' }, center: { type: 'string', default: '28.6139,77.2090' },
  radius: { type: 'string', default: '3' }, speed: { type: 'string', default: '60' } } });
const count = Number(options.drivers), radius = Number(options.radius), speed = Number(options.speed);
const [latitude, longitude] = options.center.split(',').map(Number), center = { latitude, longitude };
if (!(count >= 1 && count <= 50 && radius > 0 && speed > 0 && Math.abs(latitude) <= 85 && Math.abs(longitude) <= 180)) {
  console.error('Give 1 to 50 drivers, a center like 28.6139,77.2090, and a radius and speed above 0.');
  process.exit(1);
}

const TICK = 3; // seconds between two positions
const CARS = [['Tata', 'Tiago', 'HATCHBACK'], ['Honda', 'City', 'SEDAN'], ['Tata', 'Nexon', 'COMPACT_SUV'], ['Mahindra', 'XUV700', 'SUV'], ['Toyota', 'Innova', 'XL']];
const NAMES = ['Aarav', 'Diya', 'Kabir', 'Meera', 'Rohan', 'Sana', 'Vikram', 'Anita', 'Farhan', 'Priya'];
const COLORS = ['White', 'Silver', 'Blue', 'Red', 'Grey'];

// The accounts are used again on the next run
const file = new URL('../.run/simulator.json', import.meta.url);
const { tag, password } = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { tag: String(randomInt(1e5)).padStart(5, '0'), password: randomBytes(18).toString('base64url') };
mkdirSync(new URL('.', file), { recursive: true });
writeFileSync(file, JSON.stringify({ tag, password }), { mode: 0o600 });

const kmPerDegree = () => ({ latitude: 111.2, longitude: 111.2 * Math.cos(latitude * Math.PI / 180) });
const near = () => {
  const angle = Math.random() * 2 * Math.PI, km = radius * Math.sqrt(Math.random()), size = kmPerDegree();
  return { latitude: latitude + km * Math.sin(angle) / size.latitude, longitude: longitude + km * Math.cos(angle) / size.longitude };
};
const kmBetween = (a, b) => { const size = kmPerDegree(); return Math.hypot((a.latitude - b.latitude) * size.latitude, (a.longitude - b.longitude) * size.longitude); };

class SimulatedDriver extends Browser {
  password = password;
  position = near();
  path = [];
  ride = null;

  constructor(number) {
    super('driver');
    this.number = number;
    this.email = `simulated-driver-${tag}-${number}@example.com`;
    this.name = NAMES[number % NAMES.length];
  }

  log(text) { console.log(`${new Date().toLocaleTimeString()}  ${this.name} (${this.number}): ${text}`); }

  /** Signs up the first time. Returns true if someone has to approve this driver. */
  async prepare() {
    await this.send('GET', '/api/v1/auth/me');
    if ((await this.signIn()).status !== 200) {
      const created = await this.send('POST', '/api/v1/auth/signup/driver', { email: this.email, password, name: `${this.name} Simulated`, phoneNumber: `+919${tag}${String(this.number).padStart(4, '0')}` });
      expect(created.status === 201, `sign up of ${this.email}: ${created.status} ${created.text}`);
      expect((await this.signIn()).status === 200, 'sign in');
    }
    this.id = (await this.send('GET', '/api/v1/auth/me')).json.id;
    const profile = await until(async () => { const r = await this.send('GET', '/api/v1/drivers/me'); return r.status === 200 && r.json; }, 'the profile');
    const chosen = await this.send('PUT', '/api/v1/drivers/me/services', { services: ['RIDE', 'POOL', 'RENTAL', 'INTERCITY', 'PARCEL'] });
    expect(chosen.status === 200, `services: ${chosen.status} ${chosen.text}`);
    if (profile.approvalStatus === 'APPROVED') return false;
    const [brand, model, carType] = CARS[this.number % CARS.length];
    const saved = await this.send('PUT', '/api/v1/drivers/me', { name: `${this.name} Simulated`, licenseNumber: `SIM-${tag}-${this.number}`,
      car: { plateNumber: `DL ${tag} ${this.number}`, brand, model, carType, color: COLORS[this.number % COLORS.length] } });
    expect(saved.status === 200, `profile: ${saved.status} ${saved.text}`);
    for (const type of ['LICENCE', 'VEHICLE_REGISTRATION', 'INSURANCE']) {
      const form = new FormData();
      form.set('expiresOn', `${new Date().getFullYear() + 5}-12-31`);
      form.set('file', new Blob([`%PDF-1.7 simulated ${type}`]), 'document.pdf');
      const r = await this.send('PUT', `/api/v1/drivers/me/documents/${type}`, form);
      expect(r.status === 200, `document: ${r.status} ${r.text}`);
    }
    return true;
  }

  async call(method, path, body) {
    let r = await this.send(method, path, body);
    if (r.status === 401 && (await this.send('POST', '/api/v1/auth/refresh')).status === 204) r = await this.send(method, path, body);
    return r;
  }

  async connect() {
    if ((await this.call('GET', '/api/v1/auth/me')).status !== 200) await this.signIn();
    this.socket = await stomp(this);
    if (this.socket.refused) return;
    this.socket.subscribe('ride-offers', 'ride-status');
    this.seen = 0;
    this.ride = (await this.call('GET', '/api/v1/booking/current')).json ?? null;
    this.path = [];
    await this.call('PUT', '/api/location/drivers/me/online', this.position);
  }

  /** Fails only for a moment while a service restarts, so it always goes on. */
  async live() {
    while (!stopping) {
      try {
        if (!this.socket || this.socket.isClosed()) await this.connect();
        await this.answerOffers();
        await this.drive();
        this.socket.say('position', this.position);
      } catch (e) {
        this.log(`tries again (${e.cause?.code ?? e.message})`);
      }
      await sleep(TICK * 1000);
    }
  }

  async answerOffers() {
    const offers = this.socket.got('ride-offers');
    for (const offer of offers.slice(this.seen)) {
      if (!offer.open || this.ride || Date.parse(offer.expiresAt) < Date.now()) continue;
      this.log(`accepts ride ${offer.bookingId}`);
      this.socket.say('rideResponse', { response: true, bookingId: offer.bookingId });
    }
    this.seen = offers.length;
    if (this.ride || this.socket.got('ride-status').at(-1)?.status === 'DRIVER_ASSIGNED') {
      const ride = (await this.call('GET', '/api/v1/booking/current')).json ?? null;
      if (ride?.bookingId !== this.ride?.bookingId) this.path = []; // in a shared car the next stop can be for someone else
      this.ride = ride;
    }
  }

  async drive() {
    if (this.path.length) return this.move();
    const ride = this.ride;
    if (!ride) { this.path = [near()]; return; }
    const driving = ride.bookingStatus === 'IN_RIDE', stop = ride.stops.find(s => !s.reachedAt);
    if (driving && ride.service === 'RENTAL' && this.tour !== ride.bookingId) { // once around, then the rider has enough
      this.tour = ride.bookingId;
      this.path = [near(), near()];
      return this.move();
    }
    const target = driving ? (ride.service === 'RENTAL' ? this.position : stop?.location ?? ride.endLocation) : ride.startLocation;
    if (ride.bookingStatus !== 'CAB_ARRIVED' && kmBetween(this.position, target) > 0.02) {
      const route = await this.call('POST', '/api/location/map/route', { from: this.position, to: target });
      this.path = [...(route.json?.points ?? []), target];
      return this.move();
    }
    if (ride.bookingStatus === 'DRIVER_ASSIGNED') return this.step(ride, 'CAB_ARRIVED');
    if (ride.bookingStatus === 'CAB_ARRIVED') {
      await sleep(TICK * 1000); // the rider gets in
      return this.step(ride, 'IN_RIDE', sql(`select start_code from booking where id = ${Number(ride.bookingId)};`, 'uber_booking').trim());
    }
    if (stop) {
      await sleep(TICK * 1000);
      const r = await this.call('POST', `/api/v1/booking/${ride.bookingId}/stops/reached`);
      return this.log(r.status === 200 ? `ride ${ride.bookingId} was at a stop` : `ride ${ride.bookingId} could not stop: ${r.json?.detail}`);
    }
    await this.step(ride, 'COMPLETED', ride.service === 'PARCEL' ? sql(`select delivery_code from parcel where booking_id = ${Number(ride.bookingId)};`, 'uber_booking').trim() : undefined);
    if (ride.paymentMethod === 'CASH') {
      await until(async () => (await this.call('POST', `/api/v1/payments/bookings/${ride.bookingId}/cash`)).status === 200, 'the cash payment');
      this.log('got the cash');
    }
  }

  async step(ride, status, startCode) {
    const r = await this.call('PUT', `/api/v1/booking/${ride.bookingId}/status`, { status, startCode });
    this.log(r.status === 200 ? `ride ${ride.bookingId} is ${status}` : `ride ${ride.bookingId} could not become ${status}: ${r.json?.detail}`);
  }

  move() {
    for (let left = speed / 3600 * TICK; left > 0 && this.path.length;) {
      const next = this.path[0], km = kmBetween(this.position, next);
      if (km <= left) { this.position = next; this.path.shift(); left -= km; continue; }
      const part = left / km, step = key => this.position[key] + (next[key] - this.position[key]) * part;
      this.position = { latitude: step('latitude'), longitude: step('longitude') };
      left = 0;
    }
  }
}

let stopping = false;
const drivers = Array.from({ length: count }, (_, i) => new SimulatedDriver(i + 1));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
async function stop() {
  if (stopping) return;
  stopping = true;
  await Promise.allSettled(drivers.map(d => d.send('DELETE', '/api/location/drivers/me/online')));
  console.log('All simulated drivers are offline.');
  process.exit(0);
}

// Just after a start the gateway may not have found every service yet
await until(async () => (await new Browser('driver').send('GET', '/api/v1/auth/me').catch(() => null))?.status === 401, 'the backend. Start it with scripts/start-all.sh', 60000);
const waiting = [];
for (const driver of drivers) if (await driver.prepare()) waiting.push(driver);
if (waiting.length) {
  try {
    const ops = await staff('OPS_MANAGER');
    for (const d of waiting) {
      const r = await ops.send('PUT', `/api/v1/drivers/${d.id}/approval`, { status: 'APPROVED' });
      expect(r.status === 200, `approval: ${r.status} ${r.text}`);
    }
  } finally {
    removeStaff();
  }
}
console.log(`${count} drivers are on the road around ${options.center}. Stop them with Ctrl+C.`);
await Promise.all(drivers.map(d => d.live()));
