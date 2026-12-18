# Load testing

[`script.js`](script.js) is a [k6](https://grafana.com/docs/k6/latest/) test that
simulates real users during peak hours and reports latency percentiles
(p50, p90, p95, p99) for each endpoint.

k6 runs in Docker only: the `k6` service in [`docker-compose.yml`](../docker-compose.yml),
using the official `grafana/k6` image. Nothing needs installing. The service
has the `loadtest` profile, so `make up` and the EC2 deploy never start it, and
`make loadtest` runs it once and removes the container afterwards.

Inside the container, the local backend is `http://backend:8000` (the compose
network). That's the default when `BASE_URL` isn't set. A `BASE_URL` with
`localhost` is rewritten to `host.docker.internal`, so it still reaches your machine.

## What a simulated user does

1. Opens the courts list (`GET /courts`)
2. Opens 2–4 courts (`GET /courts/{id}`, plus availability for today). A few
   "popular" courts get most of the traffic.
3. Checks 1–3 more dates per court, mostly today and tomorrow
4. About 15% of users try to book, mostly evening slots, then reload availability.
   A `409` (slot already taken) counts as a normal result, not an error.
5. Users who booked, plus about 30% of the rest, open "My bookings"

There are random pauses between pages, like a person reading. Every simulated
user ID starts with `loadtest-` so their bookings can be removed afterwards.

## Profiles

| `PROFILE` | What it does | Length |
|---|---|---|
| `smoke` (default) | 3 sessions from 1 user, to check the script and the target work | a few min |
| `peak` | Quiet → ramp → peak for 10 min → 2× spike → wind down | 22 min |
| `stress` | Steps up to 5× peak, to find where it breaks | 23 min |
| `soak` | Holds peak for an hour (leaks, connection pool exhaustion) | 67 min |
| `prefill` | Not a test: creates `PREFILL_COUNT` bookings (default 2000) fast, so reads run against realistic data | – |

`PEAK_RATE` is **new user sessions per second** at peak (default 2). A session
lasts about a minute, so at `PEAK_RATE=2` about 120 users are on the site at
once. k6 starts sessions at this pace even when the server slows down, the way
real users keep arriving, so slow responses aren't hidden.

## Running it

```bash
# Check everything works against the local stack (start it first with make up)
make loadtest

# Fill the database with bookings first, then run a peak hour
make loadtest PROFILE=prefill
make loadtest PROFILE=peak PEAK_RATE=5

# From your laptop against EC2
make loadtest PROFILE=peak PEAK_RATE=5 BASE_URL=http://<EC2_HOST>:8000
```

You can also call the service directly, without make:

```bash
docker compose run --rm k6 run -e PROFILE=smoke script.js
```

Other settings go through `K6_ARGS`, for example:

```bash
make loadtest PROFILE=peak K6_ARGS="-e BOOK_PROB=0.3 -e THINK_SCALE=0.5"
```

| Setting | Default | Meaning |
|---|---|---|
| `BOOK_PROB` | `0.15` | Share of sessions that try to book |
| `THINK_SCALE` | `1` | Multiplier on pauses between pages (`0` = no pauses) |
| `USER_PREFIX` | `loadtest-` | Prefix for simulated user IDs (`loadtest-clean` expects the default) |
| `PREFILL_COUNT` | `2000` | Bookings created by `PROFILE=prefill` |

## Reading the results

- The terminal summary lists `http_req_duration` for each endpoint (look for
  `{name:...}`) with avg, med, p90, p95, p99 and max.
- `loadtest/results/<profile>-<time>-report.html` is a dashboard with latency
  and throughput over time. That's where you see *when* p99 started climbing.
- `loadtest/results/<profile>-<time>-summary.json` holds the same numbers for comparing runs.
- `bookings_created` and `booking_conflicts` count successful bookings and 409s.
- The run fails (non-zero exit code) if any **threshold** in `script.js` is
  broken: more than 1% errors, or an endpoint's p95/p99 above its limit. Adjust
  them to your own goals.

Latency measured from your laptop includes the internet round trip to AWS.
Run `smoke` first. Its median is roughly your network cost, and anything above
that under load comes from the server.

## Afterwards

Run these on the machine you tested (SSH in for EC2):

```bash
make loadtest-check   # slots that got booked twice (race condition in POST /bookings)
make loadtest-clean   # delete every booking made by loadtest- users, including prefill ones
```

## Before trusting the numbers

- The backend runs with `uvicorn --reload` and one worker (see `backend/Dockerfile`).
  For numbers that reflect a real deployment, run it without `--reload` and with several workers.
- Avoid testing the live site while people use it. A second EC2 instance of the same type is safer.
- On a `t3` instance, check CPU credits (`CPUCreditBalance` in CloudWatch) during long runs.
