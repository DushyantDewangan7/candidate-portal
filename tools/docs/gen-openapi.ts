// Generates docs/openapi.yaml from the services' real Express routers (every route that exists is
// listed), enriched with descriptions, roles and bodies for the endpoints people integrate with.
// Run: npx tsx tools/docs/gen-openapi.ts
import { writeFileSync } from 'node:fs';
import type { Router } from 'express';
import { buildApi as registration } from '../../services/registration/src/api';
import { buildApi as payments } from '../../services/payments/src/api';
import { buildApi as examOps } from '../../services/exam-ops/src/api';
import { buildApi as admitCards } from '../../services/admit-cards/src/api';
import { buildApi as scanning } from '../../services/scanning/src/api';
import { buildApi as scoring } from '../../services/scoring/src/api';
import { buildApi as notifications } from '../../services/notifications/src/api';
import { buildApi as publicQuery } from '../../services/public-query/src/api';

const dummy = {} as any;
const routers: Array<[string, Router]> = [
  ['registration', registration(dummy)],
  ['payments', payments(dummy, dummy)],
  ['exam-ops', examOps(dummy)],
  ['admit-cards', admitCards(dummy)],
  ['scanning', scanning(dummy)],
  ['scoring', scoring(dummy)],
  ['notifications', notifications(dummy)],
  ['public-query', publicQuery(dummy)],
];

const ops: Array<[string, string]> = [
  ['get /clock', 'Current system time (shared clock) and its offset'],
  ['post /clock', 'Set, advance, freeze, unfreeze or reset the system clock (ops)'],
  ['get /queues', 'Depth of every event and job queue, with worker counts'],
  ['get /dead-letters', 'Jobs that exhausted their retries'],
  ['post /dead-letters/{queue}/{id}/retry', 'Retry one dead letter (ops)'],
  ['get /faults', 'All fault switches currently set'],
  ['post /faults/{component}', 'Set fault switches for a simulator or worker (ops)'],
  ['delete /faults/{component}', 'Clear a component\'s fault switches (ops)'],
  ['get /traces/{id}', 'Every span recorded for one trace id, across services'],
  ['get /alerts', 'Recent alerts (corrupt sheets, disarmed revisions, exhausted messages, department give-ups)'],
  ['get /invariants', 'Every service\'s own invariant report'],
];

interface Extra {
  summary: string;
  roles?: string;
  public?: boolean;
  body?: Record<string, unknown>;
  response?: Record<string, unknown>;
}

/** Hand-written detail for the endpoints that candidates, hubs, departments and gateways call. */
const extras: Record<string, Extra> = {
  'registration post /auth/login': { summary: 'Sign in; returns a JWT used as Bearer token by every service', public: true, body: { username: 'string', password: 'string' }, response: { token: 'string', role: 'string', candidateId: 'string?' } },
  'registration post /auth/register': { summary: 'Candidate sign-up; reserves an application number', public: true, body: { username: 'string', password: 'string (6+)' } },
  'registration post /applications': { summary: 'Submit the application (one per candidate). Fee-waived applications are confirmed at once', roles: 'candidate', body: { name: 'string', dob: 'YYYY-MM-DD', phone: '10 digits', hasWhatsapp: 'boolean', districtPrefs: '3 different district codes', deptPrefs: '1-3 department ids', needsGroundFloor: 'boolean', needsScribe: 'boolean', waiverEligible: 'boolean', photoBase64: 'string', photoContentType: 'image/png | image/jpeg | image/svg+xml' } },
  'registration put /applications/me/photo': { summary: 'Replace the photo; once confirmed, only this candidate\'s admit card is reissued', roles: 'candidate' },
  'payments post /orders': { summary: 'Get or create the fee order (EXAM_FEE, or OBJECTION with ref = objection id). A retry returns the same order', roles: 'candidate', body: { purpose: 'EXAM_FEE | OBJECTION', ref: 'objection id (OBJECTION only)' } },
  'payments post /orders/{id}/pay': { summary: 'Pay. 202 PROCESSING when the gateway is slow: do not pay again; the order settles by status query. With Dodo Payments: 202 CHECKOUT with checkoutUrl, the hosted page for this attempt (pressing again returns the same page)', roles: 'candidate' },
  'payments post /orders/{id}/refresh': { summary: 'Ask the gateway about this order now (same settlement as the worker). Used when a candidate returns from a hosted checkout. Never charges', roles: 'candidate (own), finance, ops' },
  'payments get /gateway': { summary: 'Which payment gateway this deployment uses: sim (default) or dodo (Dodo Payments test mode)', public: true },
  'payments post /gateway/dodo/webhook': { summary: 'Dodo Payments webhook (only with PAYMENT_GATEWAY=dodo). Standard Webhooks headers webhook-id, webhook-timestamp, webhook-signature = v1,base64 HMAC-SHA256(secret, "id.timestamp.raw body"); timestamps over 5 min old are refused. Only triggers a status query', public: true },
  'payments post /gateway/callback': { summary: 'Payment gateway callback. Header x-pgw-signature = HMAC-SHA256(secret, raw body). Only triggers a status query; duplicates are ignored', public: true },
  'scanning post /batches': { summary: 'Register a batch manifest (serial + sha256 per sheet) before uploading. Idempotent', roles: 'hub', body: { batchId: 'string', sheets: '[{serial, sha256}]' } },
  'scanning put /batches/{batchId}/sheets/{serial}': { summary: 'Upload one sheet image (raw body). Same serial + same image: no-op. Same serial + different image: conflict for review, never overwritten', roles: 'hub' },
  'scanning get /batches/{batchId}/missing': { summary: 'Serials of the manifest not yet stored: resume a broken upload with exactly these', roles: 'hub, controller, ops' },
  'public-query post /results/lookup': { summary: 'Public result lookup by roll number and date of birth. 404 not_published before the announced minute. Rate-limited per IP (429 + Retry-After)', public: true, body: { rollNo: 'string', dob: 'YYYY-MM-DD' }, response: { revisionNo: 'int', raw: 'number', normalised: 'number', rank: 'int', selection: 'department id | null', history: '[per revision]' } },
  'public-query get /verify/{token}': { summary: 'Public QR check of an admit card: VALID / REPLACED / WITHDRAWN with masked details only (no photo, date of birth or phone)', public: true },
  'public-query get /revisions': { summary: 'Published result revisions with their reasons', public: true },
  'notifications get /departments/me/events': { summary: 'Department catch-up feed: every signed selection change after `after` (seq), in order. Use it after downtime or on a seq gap', roles: 'department' },
  'notifications post /dlr/sms': { summary: 'SMS vendor delivery receipt', public: true },
  'notifications post /dlr/whatsapp': { summary: 'WhatsApp vendor delivery receipt (may arrive late)', public: true },
  'scoring post /keys': { summary: 'Publish an answer key version (PROVISIONAL or FINAL; 150 entries {q, correct[], dropped}). FINAL decides objections and starts rescoring', roles: 'expert' },
  'scoring post /revisions': { summary: 'Stage a result revision for an announced minute (visibleFrom). Checks every precondition; re-checked every second until the minute', roles: 'controller', body: { visibleFrom: 'ISO time in the future', reason: 'string' } },
};

function routesOf(router: Router): Array<{ method: string; path: string }> {
  const out: Array<{ method: string; path: string }> = [];
  for (const layer of (router as any).stack ?? []) {
    const route = layer.route;
    if (!route) continue;
    for (const m of Object.keys(route.methods)) out.push({ method: m, path: String(route.path).replace(/:([A-Za-z]+)/g, '{$1}') });
  }
  return out;
}

const yaml: string[] = [];
const q = (s: string) => JSON.stringify(s);
yaml.push(`openapi: 3.0.3
info:
  title: ParikshaHub API
  version: "1.0"
  description: |
    Every service is reachable through the gateway at http://localhost:8080/api/<service>/... (servers below).
    Authentication: \`Authorization: Bearer <token>\` from POST /api/registration/auth/login. Each operation lists
    the roles it accepts. Every response carries \`x-trace-id\`; send your own \`x-trace-id\` to correlate.
    Department notifications are pushed as signed webhooks: see docs/events.md ("Department notifications and how to verify them").
    Generated from the services' routers by tools/docs/gen-openapi.ts.
servers:
  - url: http://localhost:8080/api
components:
  securitySchemes:
    bearer:
      type: http
      scheme: bearer
      bearerFormat: JWT
  schemas:
    Error:
      type: object
      properties:
        error: { type: string }
        message: { type: string }
        details: {}
    DepartmentNotification:
      type: object
      description: "Webhook body POSTed to a department, header x-ph-signature: t=<unix>,v1=<hex HMAC-SHA256(secret, '<t>.<raw body>')>"
      properties:
        departmentId: { type: string }
        seq: { type: integer, description: "1, 2, 3... per department with no gaps" }
        revisionNo: { type: integer }
        changes:
          type: array
          items:
            type: object
            properties:
              candidateId: { type: string }
              from: { type: string, nullable: true }
              to: { type: string, nullable: true }
        sentAt: { type: string, format: date-time }
security:
  - bearer: []
paths:`);

function emit(service: string, method: string, path: string, extra?: Extra, summary?: string) {
  yaml.push(`  ${q(`/${service}${path}`)}:`);
  yaml.push(`    ${method}:`);
  yaml.push(`      tags: [${q(service)}]`);
  yaml.push(`      summary: ${q(extra?.summary ?? summary ?? `${method.toUpperCase()} ${path}`)}`);
  if (extra?.roles) yaml.push(`      description: ${q(`Roles: ${extra.roles}`)}`);
  if (extra?.public) yaml.push('      security: []');
  const params = [...path.matchAll(/\{([A-Za-z]+)\}/g)].map((m) => m[1]);
  if (params.length) {
    yaml.push('      parameters:');
    for (const p of params) yaml.push(`        - { name: ${p}, in: path, required: true, schema: { type: string } }`);
  }
  if (extra?.body) {
    yaml.push('      requestBody:');
    yaml.push('        content:');
    yaml.push('          application/json:');
    yaml.push('            schema:');
    yaml.push('              type: object');
    yaml.push('              properties:');
    for (const [k, v] of Object.entries(extra.body)) yaml.push(`                ${k}: { description: ${q(String(v))} }`);
  }
  yaml.push('      responses:');
  yaml.push(`        "200": { description: ${q(extra?.response ? `OK: ${JSON.stringify(extra.response)}` : 'OK')} }`);
  yaml.push('        "4XX": { description: "Error", content: { application/json: { schema: { $ref: "#/components/schemas/Error" } } } }');
}

const seen = new Set<string>();
for (const [service, router] of routers) {
  const byPath = new Map<string, string[]>();
  for (const r of routesOf(router)) {
    if (r.path.startsWith('/internal/')) continue;
    const list = byPath.get(r.path) ?? [];
    list.push(r.method);
    byPath.set(r.path, list);
  }
  for (const [path, methods] of byPath) {
    yaml.push(`  ${q(`/${service}${path}`)}:`);
    for (const method of methods) {
      const key = `${service} ${method} ${path}`;
      seen.add(key);
      const extra = extras[key];
      // reuse emit's body by trimming its first line
      const before = yaml.length;
      emit(service, method, path, extra);
      yaml.splice(before, 1);
    }
  }
}
yaml.push(`  "/ops/{operation}":`);
yaml.push('    get:');
yaml.push('      tags: ["ops"]');
yaml.push(`      summary: ${q(`Ops endpoints: ${ops.map(([k, v]) => `${k} — ${v}`).join('; ')}`)}`);
yaml.push('      parameters:');
yaml.push('        - { name: operation, in: path, required: true, schema: { type: string } }');
yaml.push('      responses:');
yaml.push('        "200": { description: OK }');

const missing = Object.keys(extras).filter((k) => !seen.has(k));
if (missing.length) console.warn('extras for routes that do not exist:', missing);
writeFileSync(new URL('../../docs/openapi.yaml', import.meta.url), yaml.join('\n') + '\n');
console.log(`docs/openapi.yaml written (${seen.size} operations)`);
process.exit(0);
