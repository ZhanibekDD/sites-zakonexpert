'use strict';

const assert = require('node:assert/strict');
const express = require('express');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { registerEngagementRoutes } = require('../app/routes/engagement');
const { createLeadDelivery } = require('../modules/lead-delivery');

const logger = { warn() {} };
const example = { consent: true, name: 'Тест', phone: '00000000000', page: '/' };

async function withServer(leadsDb, action) {
  const app = express();
  app.use(express.json());
  const pass = (_req, _res, next) => next();
  let flushed = 0;
  registerEngagementRoutes(app, {
    leadsDb,
    leadDelivery: { async flush() { flushed++; } },
    leadLimiter: pass, commentLimiter: pass, requireAdminPassword: pass,
    asyncHandler: fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next),
    logger,
  });
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (route, body) => fetch(base + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    await action(post, () => flushed);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

test('stores validated submissions before acknowledging either endpoint', async () => {
  const stored = [];
  await withServer({
    async recordLead(lead) { stored.push(lead); },
  }, async (post, flushed) => {
    assert.equal((await post('/api/lead', { ...example, consent: false })).status, 400);
    assert.equal((await post('/api/lead', { ...example, phone: '123' })).status, 400);
    assert.equal(stored.length, 0);
    const present = await post('/api/lead', { ...example, source: 'google' });
    assert.equal(present.status, 200);
    assert.deepEqual(await present.json(), { ok: true });
    assert.equal(stored[0].source, 'google');
    const legacy = await post('/api/application', { ...example, bank: 'Kaspi', description: 'Тест' });
    assert.equal(legacy.status, 200);
    assert.equal(stored[1].issue, 'Kaspi');
    assert.equal(stored[1].question, 'Тест');
    assert.equal(flushed(), 2);
  });
});

test('no successful response or notification when storage is unavailable', async () => {
  for (const db of [null, { async recordLead() { throw new Error('disk full'); } }]) {
    await withServer(db, async (post, flushed) => {
      for (const route of ['/api/lead', '/api/application']) {
        const failed = await post(route, example);
        assert.equal(failed.status, 503);
        assert.equal((await failed.json()).ok, undefined);
      }
      assert.equal(flushed(), 0);
    });
  }
});

test('retries against the saved lead and does not resend after confirmation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ze-lead-test-'));
  const filename = path.join(dir, 'leads.db');
  process.env.LEADS_DB_PATH = filename;
  const leadsDb = require('../modules/leads-db');
  let attempts = 0;
  try {
    await leadsDb.recordLead(example);
    let now = Date.now();
    const telegram = {
      async notifyLead(lead) {
        assert.equal(lead.phone, example.phone);
        return ++attempts === 1 ? null : { message_id: 1 };
      },
    };
    const worker = createLeadDelivery({ leadsDb, telegram, logger, now: () => now });
    await Promise.all([worker.flush(), worker.flush()]);
    assert.equal(attempts, 1);
    assert.equal(await leadsDb.getCount(), 1);
    assert.equal((await leadsDb.getDueNotifications(now, 5)).length, 0);
    now += 60_001;
    // A new worker can resume after a restart without an in-memory queue.
    const restarted = createLeadDelivery({ leadsDb, telegram, logger, now: () => now });
    await restarted.flush();
    await restarted.flush();
    assert.equal(attempts, 2);
    assert.equal((await leadsDb.getDueNotifications(now, 5)).length, 0);
    assert.equal(typeof (await leadsDb.getRecent(1))[0].notificationDeliveredAt, 'number');
  } finally {
    delete process.env.LEADS_DB_PATH;
    if (fs.existsSync(filename)) fs.unlinkSync(filename);
    fs.rmdirSync(dir);
  }
});

test('homepage shows success only after a positive API response', async () => {
  const script = fs.readFileSync(path.join(__dirname, '../public/js/application-form.js'), 'utf8');
  for (const accept of [false, true]) {
    const cls = () => ({ classList: new Set() });
    const fallback = cls();
    const success = { ...cls(), focus() {} };
    for (const node of [fallback, success]) {
      node.classList.add('d-none');
      node.classList.remove = v => node.classList.delete(v);
    }
    const submit = { disabled: false };
    let handler;
    let body;
    const form = {
      ...cls(), querySelector() { return submit; },
      addEventListener(_event, fn) { handler = fn; }, reset() {},
    };
    const status = {};
    const elements = {
      'application-form-el': form, 'app-form-status': status,
      'app-form-fallback': fallback, 'app-form-success': success,
    };
    vm.runInNewContext(script, {
      document: { getElementById: id => elements[id] },
      location: { pathname: '/' },
      window: {},
      FormData: class {
        get(key) { return example[key]; }
        has(key) { return key === 'consent'; }
      },
      fetch: async (url, opts) => {
        assert.equal(url, '/api/lead');
        body = JSON.parse(opts.body);
        return { ok: true, async json() { return { ok: accept }; } };
      },
    });
    await handler({ preventDefault() {} });
    assert.equal(body.consent, true);
    assert.equal(form.classList.has('d-none'), accept);
    assert.equal(success.classList.has('d-none'), !accept);
    assert.equal(fallback.classList.has('d-none'), accept);
  }
});
