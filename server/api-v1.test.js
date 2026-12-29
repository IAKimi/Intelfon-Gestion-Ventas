import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { API_DOCS } from './api-docs.js';
import { mountApiV1 } from './api-v1.js';

test('cada endpoint documentado de /api/v1 está registrado', () => {
  const app = express();
  mountApiV1(app, {
    pool: { connect() { throw new Error('sin base'); }, query() { throw new Error('sin base'); } },
    bcrypt: {},
    getAppPayload: async () => ({}),
    publicUser: (u) => u,
    findUserByLogin: async () => null,
    DEFAULT_WEBHOOK_URL: '',
    parseImageDataUrl: () => null,
    sessionTtlMs: 1000,
  });
  const mounted = new Set();
  for (const layer of app._router.stack) {
    if (!layer.route) continue;
    for (const method of Object.keys(layer.route.methods)) {
      mounted.add(`${method.toUpperCase()} ${layer.route.path}`);
    }
  }
  const missing = API_DOCS.filter((d) => d.path.startsWith('/api/v1')).filter(
    (d) => !mounted.has(`${d.method} ${d.path}`)
  );
  assert.deepEqual(missing.map((d) => `${d.method} ${d.path}`), []);
});
