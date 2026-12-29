# Ride-hailing platform

A ride-hailing backend built from Spring Boot microservices, with three React web apps. This repo holds the local infrastructure and the scripts. Each service has its own repo, cloned into a folder of this one.

## Services

| Folder | Repo | Port | Purpose |
|---|---|---|---|
| `UberGateway` | [UberGateway-Springboot](https://github.com/vdroid1331/UberGateway-Springboot) | 8080 | The only way in: cookies, CSRF, routing |
| `Uber-auth-service` | [Uber-auth-service](https://github.com/vdroid1331/Uber-auth-service) | 7475 | Accounts, sign-in, tokens, roles |
| `UberProject-EntityService` | [UberProject-EntityService](https://github.com/vdroid1331/UberProject-EntityService) | 7476 | Rider and driver profiles, driver documents, saved places |
| `UberProject-BookingService` | [UberProject-BookingService](https://github.com/vdroid1331/UberProject-BookingService) | 8001 | Fares, rides, and finding a driver for them |
| `UberProject-PaymentService` | [UberPaymentService-SpringBoot](https://github.com/vdroid1331/UberPaymentService-SpringBoot) | 7478 | Payments (mock provider), refunds, ledger, earnings |
| `UberProject-LocationService` | [UberProject-LocationService](https://github.com/vdroid1331/UberProject-LocationService) | 7777 | Driver positions, who is available, nearby search, routes, place search |
| `UberSocketServer` | [SocketServer-SpringBoot](https://github.com/vdroid1331/SocketServer-SpringBoot) | 3002 | Live updates over WebSocket |
| `Uber-review-service` | [Uber-review-service](https://github.com/vdroid1331/Uber-review-service) | 7474 | Two-way ratings and reviews |
| `UberAdminService` | [UberAdminService-SpringBoot](https://github.com/vdroid1331/UberAdminService-SpringBoot) | 7479 | Audit log, dashboard numbers, feature switches, service health, failed messages |
| `UberSupportService` | [UberSupportService-SpringBoot](https://github.com/vdroid1331/UberSupportService-SpringBoot) | 7480 | Support chat, tickets, help articles, AI assistant |
| `UberServiceDiscovery` | [UberServiceDiscovery](https://github.com/vdroid1331/UberServiceDiscovery) | 8761 | Eureka |
| `UberCommon` | [UberSpringboot-Common](https://github.com/vdroid1331/UberSpringboot-Common) | | Shared events and request types, security, service clients, Kafka support |
| `frontend` | [uber-springboot-frontend](https://github.com/vdroid1331/uber-springboot-frontend) | 5173 to 5175 | Rider, driver and admin apps |

The folder names matter: the scripts and builds expect them.

## How it fits together

```mermaid
flowchart LR
  apps[Web apps] --> gateway[Gateway]
  gateway --> auth[Auth] & entity[Entity] & booking[Booking] & payment[Payment] & location[Location] & socket[Socket] & review[Review] & admin[Admin] & support[Support]
  auth & entity & booking & payment & location & socket & review & admin & support <--> kafka[(Kafka)]
  booking & location --> entity
  booking --> location
  entity --> storage[(Document storage)]
  review --> booking
  admin --> location
  support --> booking & payment
  support --> gemini[Gemini API]
```

### How a ride finds its driver

```mermaid
sequenceDiagram
  actor Rider
  actor Drivers
  Rider->>Booking: POST /booking
  Booking->>Location: ride.requested
  Location->>Booking: ride.candidates (nearest available drivers)
  Booking->>Socket: ride.offers
  Socket->>Drivers: offer
  Drivers->>Socket: accept
  Socket->>Booking: ride.accepted
  Note over Booking: one conditional update: the first driver wins
  Booking->>Socket: ride.status, and ride.offers for the others (closed)
  Socket->>Rider: DRIVER_ASSIGNED
  Socket->>Drivers: assigned, or offer gone
```

If nobody accepts within 15 seconds, booking asks again with a wider radius (5, 10, then 15 km). After that the ride ends as `NO_DRIVER_FOUND`.

| Topic | Key | From | To |
|---|---|---|---|
| `user.registered` | user | auth | entity, admin |
| `account.status` | user | auth | entity |
| `driver.profile` | driver | entity | location |
| `driver.position` | driver | socket | location |
| `driver.location` | driver | location | socket |
| `ride.requested` | booking | booking | location |
| `ride.candidates` | booking | location | booking |
| `ride.offers` | booking | booking | socket |
| `ride.accepted`, `ride.declined` | booking | socket | booking |
| `ride.status` | booking | booking | socket, location, admin |
| `payment.requested` | booking | booking | payment |
| `payment.status` | booking | payment | booking, socket, admin |
| `rating.changed` | person | review | entity |
| `support.chat` | person | support | socket |
| `admin.action` | what it is about | every service with staff actions | admin |

A message that cannot be handled goes to the same topic with `.dlt` at the end. Staff see it in the admin app and can send it again.

### From the ride to the money

1. The rider asks for prices. Booking gets the route from location and saves one quote per car type.
2. The rider books with a quote. The driver needs the rider's 4-digit code to start.
3. When the ride is complete, payment receives the amount from booking, and the rider pays online or in cash.
4. The payment is split between driver and platform in a double-entry ledger, and both sides can rate each other.

Payments use a mock provider: no real money and no card details.

### Staff

Staff actions are in the service that owns the data, and each has its own permission. Every one is saved together with an `admin.action` event, which ends up in an audit log that nobody can change. Refunds, role changes and exports need a new authenticator code, and phone and document numbers are masked until someone gives a reason to see them.

### Support

Riders and drivers chat on the help page. An AI assistant (Gemini) answers first, from the help articles and the person's own rides, and hands over to staff when it cannot help. It can ask for a refund but never approve one. Messages about danger go to staff at once, without the model. Without `GEMINI_API_KEY` in `infra/.env`, or when the free quota is used up, staff answer.

On the free tier, Google may use what is sent to improve its products. Use invented data only, and switch to the paid tier before real people use it.

### Rules

- Each service has its own MySQL database. Records of other services are referenced by ID only.
- Changes travel as Kafka events. They are saved in the same transaction as the change (outbox), so a crash or a Kafka outage does not lose them, and consumers skip events they have handled before.
- Services find each other through Eureka and call each other with short-lived service tokens.
- Every service checks tokens and permissions itself, so skipping the gateway gains nothing.

## Set up

Java 25, Node 26, pnpm 12 and Docker are needed. The scripts are written for macOS.

```bash
scripts/create-secrets.sh   # creates infra/.env with random secrets
scripts/doctor.sh           # checks this machine and says what to fix
```

The support assistant needs a free key from [Google AI Studio](https://aistudio.google.com/apikey) as `GEMINI_API_KEY` in `infra/.env`. `scripts/doctor.sh --gemini` tests it.

To get an admin account, set `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `infra/.env`. It is created when auth starts, and the first sign-in sets up an authenticator app.

## Run

```bash
scripts/start-all.sh            # builds and starts everything; --docker runs the services in containers
node scripts/smoke-test.mjs     # signup, approval, a full ride, payment, refund, ratings, support and staff actions, then every role against every endpoint
scripts/stop-all.sh             # database contents are kept
```

Then start the apps as described in the [frontend repo](https://github.com/vdroid1331/uber-springboot-frontend). Some scripts help while trying them:

```bash
node scripts/simulate-drivers.mjs                    # cars that drive around New Delhi, accept rides and complete them
node scripts/approve-driver.mjs driver@example.com   # approves a driver who added a car and documents, without the admin app
```

`--center 12.97,77.59` moves the simulated drivers to another city. The other options are at the top of the script.

| Address | What |
|---|---|
| http://localhost:8080 | Gateway |
| http://localhost:8761 | Eureka dashboard |
| http://localhost:8025 | Test mailbox. Every email and phone code arrives here |

Routes come from the public OSRM demo server, which receives the coordinates of test rides. Set `OSRM_URL` in `infra/.env` to your own server, or to nothing to estimate without a map. The place search uses the public Photon demo server in the same way (`PHOTON_URL`).

If another program uses port 3002, set `SOCKET_PORT` in `infra/.env`.
