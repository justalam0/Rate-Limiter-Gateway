# Rate Limiter Gateway

A lightweight **API Gateway** built with Express that sits in front of the backend services and enforces **rate limiting** using Redis. It supports five different rate limiting algorithms, request logging, and per client stats tracking with a minimal web console to monitor traffic in real time.

---

## Features

-  **5 Rate Limiting Algorithms** — choose per request via query param
  - Fixed Window Counter
  - Sliding Window Log
  - Sliding Window Counter
  - Token Bucket
  - Leaky Bucket
  
-  **Reverse Proxy** — forwards `/api/*` requests to the backend service
-  **Stats Tracking** — tracks total/allowed/blocked requests per client (by IP)
-  **Request Logging** — structured logging via Winston (console + file logs, separate log for blocked requests)
-  **Gateway Console UI** — simple HTML dashboard to test and visualize rate limiting behavior
-  **Redis-backed** — all algorithms use atomic Redis Lua scripts for consistency under concurrent load

---

## Tech Stack

- **Node.js** + **Express 5**
- **Redis** (via `ioredis`) + **atomic Redis Lua scripts** — for race-condition-free distributed rate limit state
- **http-proxy-middleware** — reverse proxy to backend
- **Winston** — logging
- **CORS**

---

## Atomic Redis Lua Scripts

All 5 rate limiting algorithms execute their read–compute–write logic inside **atomic Redis Lua scripts** via `redis.eval(...)`.

**Why this matters:**
- **No race conditions (TOCTOU):** Under concurrent bursts across one or more gateway instances, a naive `GET` followed by `INCR` can let extra requests slip through. Redis runs each Lua script atomically on its single-threaded engine, so no other command can interleave mid-check.
- **Single network round-trip:** Instead of 2–4 round-trips per request between Node.js and Redis, the entire check-and-update happens in one `EVAL` call.
- **Clock-drift & collision safety:**
  - `slidingWindowLog` appends a UUID to each timestamp (`${now}:${randomUUID()}`) so concurrent requests in the same millisecond never collide inside the `ZSET`.
  - `tokenBucket` and `leakyBucket` clamp elapsed time with `math.max(0, now - lastTime)` so small clock drift between gateway instances never produces negative refills.
  - `fixedWindowCounter` restores `EXPIRE` if a key ever lacks a TTL (`TTL == -1`).

| Algorithm | Redis Data Structure | Atomicity Guarantee |
|-----------|----------------------|---------------------|
| Fixed Window Counter | String (`INCR` + `EXPIRE`) | Atomic increment & TTL set |
| Sliding Window Log | Sorted Set (`ZREMRANGEBYSCORE` + `ZCARD` + `ZADD`) | Atomic prune, count & insert |
| Sliding Window Counter | 2 Window Strings (`GET` + `INCR` + `EXPIRE`) | Atomic weighted estimate & increment |
| Token Bucket | Hash (`HMGET` + `HMSET` + `EXPIRE`) | Atomic lazy refill & token deduct |
| Leaky Bucket | Hash (`HMGET` + `HMSET` + `EXPIRE`) | Atomic lazy leak & enqueue |

---

## Project Structure

```
Rate-Limiter-Gateway/
├── server.js                  # Main gateway server (port 8080)
├── mockServer.js               # Sample backend service (port 3000)
├── UI/
│   └── index.html              # Gateway Console frontend
├── src/
│   ├── algorithms/
│   │   ├── fixedWindowCounter.js
│   │   ├── slidingWindowLog.js
│   │   ├── slidingWindowCounter.js
│   │   ├── tokenBucket.js
│   │   └── leakyBucket.js
│   ├── config/
│   │   ├── rateLimitConfig.js  # Algorithm & limit configuration
│   │   └── redisClient.js      # Redis connection
│   └── middleware/
│       ├── rateLimiter.js      # Applies the selected algorithm
│       ├── requestLogger.js    # Logs every request
│       ├── statsTracker.js     # Tracks per-client stats
│       └── logger.js           # Winston logger setup
```

---

## Getting Started

### Prerequisites

- Node.js (`22.15+` LTS recommended; matches `http-proxy-middleware@4` engine requirements)
- Redis server running locally (`redis-server`)

### Installation

```bash
git clone https://github.com/justalam0/Rate-Limiter-Gateway
cd Rate-Limiter-Gateway
npm install
```

### Running the project

You need **two terminals** — one for Redis and one for the gateway (when `UPSTREAM_TARGET` is not set, `server.js` automatically starts the mock backend on port `3000`):

```bash
# Terminal 1 - start Redis (if not already running)
redis-server

# Terminal 2 - start the gateway (also starts mock backend on port 3000)
node server.js
# runs on http://localhost:8080
```

Now all requests to `http://localhost:8080/api/*` will pass through the rate limiter before being proxied to the backend.

---

## Usage

### Making a request through the gateway

```bash
curl "http://localhost:8080/api/users?algo=fixedWindow"
curl "http://localhost:8080/api/posts?algo=tokenBucket"
```

The `algo` query parameter selects which rate limiting strategy to apply:

| Value             | Algorithm               |
|-------------------|--------------------------|
| `fixedWindow`     | Fixed Window Counter     |
| `slidingLog`      | Sliding Window Log       |
| `slidingCounter`  | Sliding Window Counter   |
| `tokenBucket`     | Token Bucket             |
| `leakyBucket`     | Leaky Bucket             |

If no `algo` param is passed, the gateway checks `ROUTE_ALGO_MAP` (e.g., `/api/users` → `fixedWindow`, `/api/posts` → `tokenBucket`) and falls back to `DEFAULT_ALGO` (`tokenBucket`).

> **Production note:** Query parameter overrides (`?algo=...`) let clients switch algorithm buckets during testing. Set `ALLOW_ALGO_OVERRIDE=false` in production so clients cannot override the configured algorithm. Set `TRUST_PROXY=1` (or `true`) when running behind a reverse proxy or load balancer so `req.ip` reflects the real client IP. Rate-limit keys are scoped per `(algorithm, clientId)` intentionally so unknown paths cannot create unbounded Redis keys. Note that `http-proxy-middleware` prepends `/api` to proxied paths; adjust `pathRewrite` in `server.js` if your `UPSTREAM_TARGET` expects a different prefix.

### Health check

```bash
GET http://localhost:8080/health
```

### View stats

```bash
GET http://localhost:8080/stats
```

Returns per-client request counts:

```json
{
  "127.0.0.1": { "total": 12, "allowed": 9, "blocked": 3, "errors": 0 }
}
```

---

## Configuration

Rate limit values can be adjusted in `src/config/rateLimitConfig.js`:

```js
export const limit = 10          // requests allowed per window
export const capacity = 5        // bucket capacity (token/leaky bucket)
export const windowSize = 10     // window size in seconds
export const refillRate = 1      // tokens added per second
```

---

## Gateway Console (Frontend)

A simple UI (`UI/index.html`) is included to test the gateway and visualize allowed vs blocked requests in real time. Just open the file in your browser once the gateway is running.

**Screenshots:**
![Dashboard Empty](./docs/screenshots/dashboard-empty.png)
![Rate Limiting Logs](./docs/screenshots/rate-limiting-logs.png)

---

## Logging

Logs are written using Winston to:
- `logs/requests.log` — all requests
- `logs/blocked.log` — only rate-limited (429) requests (`warn` level only; `5xx` errors are excluded)

---

## Testing

Run the unit test suite (Node built-in test runner, mocked Redis):

```bash
npm test
```

> Load tests and live Redis integration tests are not included yet.

---

## Author

Mohd Mehtab Alam
