// k6 load test: result lookups through nginx, the way candidates hit the site on result day.
//   docker compose run --rm k6                      (default ramp)
//   docker compose run --rm -e PEAK_VUS=1500 k6     (push harder)
// Needs a published result revision (run scenario 12 first) so lookups return 200.
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Rate, Trend } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://localhost:8080';
const PEAK = Number(__ENV.PEAK_VUS || 600);
const ok = new Rate('lookup_ok');
const notPublished = new Rate('lookup_not_published');
const throttled = new Rate('lookup_throttled');
const latency = new Trend('lookup_ms', true);

export const options = {
  scenarios: {
    result_day: {
      executor: 'ramping-vus',
      startVUs: 10,
      stages: [
        { duration: '20s', target: Math.round(PEAK / 4) },
        { duration: '30s', target: Math.round(PEAK / 2) },
        { duration: '30s', target: PEAK },
        { duration: '40s', target: PEAK },
        { duration: '10s', target: 0 },
      ],
      gracefulRampDown: '5s',
    },
  },
  thresholds: {
    lookup_ms: ['p(95)<500'],
    http_req_failed: ['rate<0.01'],
  },
};

export function setup() {
  const login = http.post(`${BASE}/api/registration/auth/login`, JSON.stringify({ username: 'ops', password: 'demo123' }), {
    headers: { 'content-type': 'application/json' },
  });
  const token = login.json('token');
  const sample = http.get(`${BASE}/api/registration/internal/sample?count=2000`, { headers: { authorization: `Bearer ${token}` } });
  return { candidates: sample.json('candidates') };
}

export default function (data) {
  const c = data.candidates[Math.floor(Math.random() * data.candidates.length)];
  const res = http.post(`${BASE}/api/public-query/results/lookup`, JSON.stringify({ rollNo: c.candidateId, dob: c.dob }), {
    // Each virtual candidate has their own (TEST-NET) address, so the per-IP rate limit applies per
    // candidate as on result day. public-query only accepts this header from the private network.
    headers: { 'content-type': 'application/json', 'x-forwarded-for': `198.51.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}`, 'x-load-test': '1' },
    tags: { name: 'lookup' },
  });
  latency.add(res.timings.duration);
  ok.add(res.status === 200);
  notPublished.add(res.status === 404);
  throttled.add(res.status === 429);
  check(res, { 'no server error': (r) => r.status < 500 });
  sleep(0.2 + Math.random() * 0.3);
}
