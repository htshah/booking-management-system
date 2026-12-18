// k6 load test for the Rally Courts API.
//
// Simulates real user sessions (browse courts -> open a few courts -> check
// dates -> sometimes book -> sometimes check "My bookings") and shapes the
// traffic like a peak hour. See loadtest/README.md for how to run it.
//
// Settings (all optional, passed as `-e NAME=value`):
//   BASE_URL     API to hit                      default http://backend:8000
//   PROFILE      smoke | peak | stress | soak | prefill        default smoke
//   PEAK_RATE    new user sessions per second at peak           default 2
//   BOOK_PROB    share of sessions that try to book (0-1)       default 0.15
//   THINK_SCALE  multiplier on pauses between pages (0 = none)  default 1
//   USER_PREFIX  prefix for simulated user IDs                  default loadtest-
//   PREFILL_COUNT  bookings to create with PROFILE=prefill      default 2000

import http from "k6/http";
import { check, group, sleep, fail } from "k6";
import { Counter } from "k6/metrics";

// The default is the backend's name on the docker compose network.
const BASE_URL = (__ENV.BASE_URL || "http://backend:8000").replace(/\/$/, "");
const PROFILE = __ENV.PROFILE || "smoke";
const PEAK_RATE = Number(__ENV.PEAK_RATE || 2);
const BOOK_PROB = Number(__ENV.BOOK_PROB || 0.15);
const THINK_SCALE = Number(__ENV.THINK_SCALE ?? 1);
const USER_PREFIX = __ENV.USER_PREFIX || "loadtest-";
const PREFILL_COUNT = Number(__ENV.PREFILL_COUNT || 2000);

// A session lasts roughly 30-90s with default think times, so concurrent
// users at a given moment ~= sessions/sec * ~60s. Size the VU pool for that.
const SESSION_SECONDS = Math.max(10, 75 * THINK_SCALE);
const vusFor = (rate) => Math.ceil(rate * SESSION_SECONDS * 1.5) + 5;

// k6 needs whole-number stage targets, so the arrival-rate profiles count new
// sessions per minute: perMin(2) = twice PEAK_RATE, as sessions per minute.
const perMin = (multiple) => Math.round(PEAK_RATE * multiple * 60);

const bookingsCreated = new Counter("bookings_created");
const bookingConflicts = new Counter("booking_conflicts");

// ---------------------------------------------------------------------------
// Load profiles. "Arrival rate" executors start new sessions at a set pace no
// matter how slow the server gets, like real users do. That keeps p99 honest.
// ---------------------------------------------------------------------------
const profiles = {
  // A few sessions to check the script and the target work.
  smoke: {
    executor: "per-vu-iterations",
    vus: 1,
    iterations: 3,
    maxDuration: "5m",
  },

  // One peak hour, compressed: quiet -> ramp -> peak -> spike -> back down.
  peak: {
    executor: "ramping-arrival-rate",
    startRate: 0,
    timeUnit: "1m",
    preAllocatedVUs: vusFor(PEAK_RATE),
    maxVUs: vusFor(PEAK_RATE * 2),
    stages: [
      { target: perMin(0.2), duration: "2m" }, // early evening
      { target: perMin(1), duration: "3m" }, // ramp into peak
      { target: perMin(1), duration: "10m" }, // sustained peak
      { target: perMin(2), duration: "1m" }, // spike (e.g. slots released)
      { target: perMin(2), duration: "2m" },
      { target: perMin(1), duration: "1m" },
      { target: 0, duration: "3m" }, // wind down
    ],
  },

  // Keep stepping load up to find where latency or errors break.
  stress: {
    executor: "ramping-arrival-rate",
    startRate: 0,
    timeUnit: "1m",
    preAllocatedVUs: vusFor(PEAK_RATE),
    maxVUs: vusFor(PEAK_RATE * 5),
    stages: [
      { target: perMin(1), duration: "3m" },
      { target: perMin(1), duration: "3m" },
      { target: perMin(2), duration: "2m" },
      { target: perMin(2), duration: "3m" },
      { target: perMin(3), duration: "2m" },
      { target: perMin(3), duration: "3m" },
      { target: perMin(5), duration: "2m" },
      { target: perMin(5), duration: "3m" },
      { target: 0, duration: "2m" },
    ],
  },

  // Hold peak for an hour to catch leaks and connection pool exhaustion.
  soak: {
    executor: "ramping-arrival-rate",
    startRate: 0,
    timeUnit: "1m",
    preAllocatedVUs: vusFor(PEAK_RATE),
    maxVUs: vusFor(PEAK_RATE * 1.5),
    stages: [
      { target: perMin(1), duration: "5m" },
      { target: perMin(1), duration: "60m" },
      { target: 0, duration: "2m" },
    ],
  },

  // Not a test: quickly fills the database with bookings so the endpoints
  // that read bookings are measured against a realistic amount of data.
  prefill: {
    executor: "shared-iterations",
    vus: 10,
    iterations: PREFILL_COUNT,
    maxDuration: "30m",
  },
};

if (!profiles[PROFILE]) {
  throw new Error(`Unknown PROFILE "${PROFILE}". Use one of: ${Object.keys(profiles).join(", ")}`);
}

export const options = {
  scenarios: {
    [PROFILE]: {
      ...profiles[PROFILE],
      exec: PROFILE === "prefill" ? "prefill" : "userSession",
    },
  },
  // Show p99 in the end-of-run summary (k6 leaves it out by default).
  summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max"],
  // A run "fails" (non-zero exit code) if these are broken. Tune to your goals.
  thresholds:
    PROFILE === "prefill"
      ? {}
      : {
          http_req_failed: ["rate<0.01"],
          "http_req_duration{name:GET /courts}": ["p(95)<500", "p(99)<1000"],
          "http_req_duration{name:GET /courts/{id}}": ["p(95)<300", "p(99)<800"],
          "http_req_duration{name:GET /courts/{id}/availability}": ["p(95)<500", "p(99)<1000"],
          "http_req_duration{name:POST /bookings}": ["p(95)<500", "p(99)<1000"],
          "http_req_duration{name:GET /bookings}": ["p(95)<500", "p(99)<1000"],
        },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function think(minSeconds, maxSeconds) {
  if (THINK_SCALE <= 0) return;
  sleep((minSeconds + Math.random() * (maxSeconds - minSeconds)) * THINK_SCALE);
}

function uuid() {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

// Pick from a list where earlier entries are more likely. Used to make a few
// courts "popular" and near dates more common, like real demand.
function pickSkewed(list, hotShare = 0.2, hotWeight = 0.7) {
  const hotCount = Math.max(1, Math.floor(list.length * hotShare));
  if (Math.random() < hotWeight) return list[Math.floor(Math.random() * hotCount)];
  return list[Math.floor(Math.random() * list.length)];
}

function isoDate(daysFromToday) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + daysFromToday);
  return d.toISOString().slice(0, 10);
}

// Today and tomorrow are much more popular than next week.
function pickDate() {
  const r = Math.random();
  if (r < 0.45) return isoDate(0);
  if (r < 0.75) return isoDate(1);
  return isoDate(2 + Math.floor(Math.random() * 5));
}

// 409 "slot already booked" is a normal outcome when users race for a slot.
const bookingStatuses = http.expectedStatuses(200, 409);

function getJson(url, name) {
  const res = http.get(url, { tags: { name } });
  check(res, { [`${name} is 200`]: (r) => r.status === 200 });
  return res.status === 200 ? res.json() : null;
}

function getAvailability(courtId, date) {
  return getJson(
    `${BASE_URL}/courts/${courtId}/availability?date=${date}`,
    "GET /courts/{id}/availability"
  );
}

// Prefer evening slots (5pm-10pm), which is when courts get contested.
function pickSlot(slots) {
  const open = (slots || []).filter((s) => s.available);
  if (open.length === 0) return null;
  const evening = open.filter((s) => Number(s.start_timestamp.slice(11, 13)) >= 17);
  const pool = evening.length > 0 && Math.random() < 0.75 ? evening : open;
  return pool[Math.floor(Math.random() * pool.length)];
}

function book(userId, courtId, slot) {
  const res = http.post(
    `${BASE_URL}/bookings`,
    JSON.stringify({
      user_id: userId,
      court_id: courtId,
      start_timestamp: slot.start_timestamp,
      end_timestamp: slot.end_timestamp,
    }),
    {
      headers: { "Content-Type": "application/json" },
      tags: { name: "POST /bookings" },
      responseCallback: bookingStatuses,
    }
  );
  check(res, { "POST /bookings is 200 or 409": (r) => r.status === 200 || r.status === 409 });
  if (res.status === 200) bookingsCreated.add(1);
  if (res.status === 409) bookingConflicts.add(1);
  return res.status;
}

// ---------------------------------------------------------------------------
// Runs once before the test: fetch the court IDs to browse.
// ---------------------------------------------------------------------------
export function setup() {
  const res = http.get(`${BASE_URL}/courts`, { tags: { name: "setup" } });
  if (res.status !== 200) fail(`GET ${BASE_URL}/courts returned ${res.status}`);
  const courtIds = res.json().map((c) => c.id);
  if (courtIds.length === 0) fail("No courts found. Seed the database first (make seed).");
  console.log(`Target ${BASE_URL}: ${courtIds.length} courts, profile "${PROFILE}"`);
  return { courtIds };
}

// ---------------------------------------------------------------------------
// One simulated user visiting the site.
// ---------------------------------------------------------------------------
export function userSession({ courtIds }) {
  const userId = `${USER_PREFIX}${uuid()}`;
  const wantsToBook = Math.random() < BOOK_PROB;

  group("browse courts", () => {
    getJson(`${BASE_URL}/courts`, "GET /courts");
  });
  think(3, 8);

  const courtsToOpen = 2 + Math.floor(Math.random() * 3); // 2-4 courts
  let booked = false;

  for (let i = 0; i < courtsToOpen && !booked; i++) {
    const courtId = pickSkewed(courtIds);

    group("court detail", () => {
      getJson(`${BASE_URL}/courts/${courtId}`, "GET /courts/{id}");
      let slots = getAvailability(courtId, isoDate(0));
      think(2, 6);

      const datesToCheck = 1 + Math.floor(Math.random() * 3); // 1-3 other dates
      for (let d = 0; d < datesToCheck; d++) {
        const date = pickDate();
        slots = getAvailability(courtId, date);
        think(2, 5);

        if (wantsToBook && !booked) {
          const slot = pickSlot(slots);
          if (slot) {
            const status = book(userId, courtId, slot);
            // The page reloads availability after a booking attempt.
            getAvailability(courtId, date);
            booked = status === 200;
            think(1, 3);
          }
        }
      }
    });
    think(2, 6);
  }

  // Users who booked almost always check "My bookings"; some others do too.
  if (booked || Math.random() < 0.3) {
    group("my bookings", () => {
      getJson(`${BASE_URL}/bookings?user_id=${userId}`, "GET /bookings");
    });
    think(2, 5);
  }
}

// ---------------------------------------------------------------------------
// PROFILE=prefill: create bookings fast, spread over the next two weeks.
// ---------------------------------------------------------------------------
export function prefill({ courtIds }) {
  const courtId = courtIds[Math.floor(Math.random() * courtIds.length)];
  const day = isoDate(Math.floor(Math.random() * 14));
  const hour = 6 + Math.floor(Math.random() * 16); // matches the API's 6am-10pm slots
  const hh = String(hour).padStart(2, "0");
  const hh1 = String(hour + 1).padStart(2, "0");
  book(`${USER_PREFIX}prefill-${uuid()}`, courtId, {
    start_timestamp: `${day}T${hh}:00:00`,
    end_timestamp: `${day}T${hh1}:00:00`,
  });
}
