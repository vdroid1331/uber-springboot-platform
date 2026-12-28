# Ride-hailing platform

A ride-hailing backend built from Spring Boot microservices, with three React web apps. This repo holds the local infrastructure and the scripts. Each service has its own repo, cloned into a folder of this one.

## Services

| Folder | Repo | Port | Purpose |
|---|---|---|---|
| `UberGateway` | [UberGateway-Springboot](https://github.com/vdroid1331/UberGateway-Springboot) | 8080 | The only way in: cookies, CSRF, routing |
| `Uber-auth-service` | [Uber-auth-service](https://github.com/vdroid1331/Uber-auth-service) | 7475 | Accounts, sign-in, tokens, roles |
| `UberProject-EntityService` | [UberProject-EntityService](https://github.com/vdroid1331/UberProject-EntityService) | 7476 | Rider and driver profiles |
| `UberProject-BookingService` | [UberProject-BookingService](https://github.com/vdroid1331/UberProject-BookingService) | 8001 | Rides |
| `UberProject-LocationService` | [UberProject-LocationService](https://github.com/vdroid1331/UberProject-LocationService) | 7777 | Driver positions, nearby search |
| `UberSocketServer` | [SocketServer-SpringBoot](https://github.com/vdroid1331/SocketServer-SpringBoot) | 3002 | Ride offers over WebSocket |
| `Uber-review-service` | [Uber-review-service](https://github.com/vdroid1331/Uber-review-service) | 7474 | Reviews |
| `UberServiceDiscovery` | [UberServiceDiscovery](https://github.com/vdroid1331/UberServiceDiscovery) | 8761 | Eureka |
| `UberCommon` | [UberSpringboot-Common](https://github.com/vdroid1331/UberSpringboot-Common) | | Shared request types, security, service clients |
| `frontend` | [uber-springboot-frontend](https://github.com/vdroid1331/uber-springboot-frontend) | 5173 to 5175 | Rider, driver and admin apps |

The folder names matter: the scripts and builds expect them.

## How it fits together

```mermaid
flowchart LR
  apps[Web apps] --> gateway[Gateway]
  gateway --> auth[Auth] & entity[Entity] & booking[Booking] & location[Location] & socket[Socket] & review[Review]
  auth -- user.registered --> kafka[(Kafka)] --> entity
  booking --> entity & location & socket
  socket --> booking
  review --> booking
```

- Each service has its own MySQL database. Records of other services are referenced by ID only.
- Services find each other through Eureka and call each other with short-lived service tokens.
- Every service checks tokens and permissions itself, so skipping the gateway gains nothing.

## Set up

Java 25, Node 26, pnpm 12 and Docker are needed. The scripts are written for macOS.

```bash
scripts/create-secrets.sh   # creates infra/.env with random secrets
scripts/doctor.sh           # checks this machine and says what to fix
```

To get an admin account, set `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `infra/.env`. It is created when auth starts, and the first sign-in sets up an authenticator app.

## Run

```bash
scripts/start-all.sh            # builds and starts everything; --docker runs the services in containers
node scripts/smoke-test.mjs     # signup, approval, a ride and a review, then every role against every endpoint
scripts/stop-all.sh             # database contents are kept
```

| Address | What |
|---|---|
| http://localhost:8080 | Gateway |
| http://localhost:8761 | Eureka dashboard |
| http://localhost:8025 | Test mailbox. Every email and phone code arrives here |

If another program uses port 3002, set `SOCKET_PORT` in `infra/.env`.
