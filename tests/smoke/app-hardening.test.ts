import request from 'supertest';
import { createApp } from '../../src/app';
import { loadEnv } from '../../src/config/env';
import { createInMemoryM1Repositories } from '../../src/repositories/in-memory-m1-repository';

describe('M0/M1 Express App Hardening Smoke Tests', () => {
  const app = createApp({ repositories: createInMemoryM1Repositories() });

  describe('JSON Body Parser Error Hardening', () => {
    it('returns 400 BAD_REQUEST for malformed JSON payloads without leaking parser internals', async () => {
      const response = await request(app)
        .post('/api/v1/transactions')
        .set('Content-Type', 'application/json')
        .send('{"entries": [');

      expect(response.status).toBe(400);
      expect(response.headers['content-type']).toMatch(/application\/json/i);
      expect(response.body).toEqual({
        error: 'BAD_REQUEST',
        message: 'Invalid JSON payload',
      });

      const serialized = JSON.stringify(response.body);
      expect(serialized).not.toContain('SyntaxError');
      expect(serialized).not.toContain('Unexpected end');
      expect(serialized).not.toContain('stack');
    });

    it('returns 400 BAD_REQUEST for malformed JSON even on non-/api/v1 routes', async () => {
      const response = await request(app)
        .post('/does-not-exist')
        .set('Content-Type', 'application/json')
        .send('{invalid-json}');

      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        error: 'BAD_REQUEST',
        message: 'Invalid JSON payload',
      });
    });

    it('returns 413 PAYLOAD_TOO_LARGE when JSON payload exceeds the 100kb limit', async () => {
      const oversizedPayload = JSON.stringify({ data: 'a'.repeat(110 * 1024) });

      const response = await request(app)
        .post('/api/v1/transactions')
        .set('Content-Type', 'application/json')
        .send(oversizedPayload);

      expect(response.status).toBe(413);
      expect(response.headers['content-type']).toMatch(/application\/json/i);
      expect(response.body).toEqual({
        error: 'PAYLOAD_TOO_LARGE',
        message: 'Request payload exceeds maximum allowed size',
      });
    });

    it('accepts JSON payloads below the 100kb limit (reaches M1 auth guard instead of 413)', async () => {
      const normalPayload = JSON.stringify({ data: 'a'.repeat(10 * 1024) });

      const response = await request(app)
        .post('/api/v1/transactions')
        .set('Content-Type', 'application/json')
        .send(normalPayload);

      expect(response.status).toBe(401);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['pragma']).toBe('no-cache');
      expect(response.body).toEqual({
        error: 'UNAUTHORIZED',
        message: expect.any(String),
      });
    });
  });

  describe('Financial API Cache-Control & Pragma Headers (/api/v1/*)', () => {
    it('emits Cache-Control: no-store and Pragma: no-cache on unauthenticated GET /api/v1/accounts (401 UNAUTHORIZED)', async () => {
      const response = await request(app).get('/api/v1/accounts');

      expect(response.status).toBe(401);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['pragma']).toBe('no-cache');
      expect(response.body).toEqual({
        error: 'UNAUTHORIZED',
        message: expect.any(String),
      });
    });

    it('emits Cache-Control: no-store and Pragma: no-cache on unauthenticated POST /api/v1/transactions (401 UNAUTHORIZED)', async () => {
      const response = await request(app).post('/api/v1/transactions').send({});

      expect(response.status).toBe(401);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['pragma']).toBe('no-cache');
      expect(response.body).toEqual({
        error: 'UNAUTHORIZED',
        message: expect.any(String),
      });
    });

    it('emits Cache-Control: no-store and Pragma: no-cache on unknown /api/v1/does-not-exist (404 NOT_FOUND)', async () => {
      const response = await request(app).get('/api/v1/does-not-exist');

      expect(response.status).toBe(404);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['pragma']).toBe('no-cache');
      expect(response.body).toEqual({
        error: 'NOT_FOUND',
        message: 'Route not found',
      });
    });

    it('emits Cache-Control: no-store and Pragma: no-cache on the /api/v1 prefix root', async () => {
      const response = await request(app).get('/api/v1');

      expect(response.status).toBe(404);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['pragma']).toBe('no-cache');
    });
  });

  describe('Trust Proxy & Strict CORS Configuration', () => {
    it('configures Express trust proxy from env.TRUST_PROXY_HOPS', () => {
      const defaultApp = createApp({
        env: loadEnv({ NODE_ENV: 'test' }),
        repositories: createInMemoryM1Repositories(),
      });
      const proxiedApp = createApp({
        env: loadEnv({ NODE_ENV: 'test', TRUST_PROXY_HOPS: '2' }),
        repositories: createInMemoryM1Repositories(),
      });

      expect(defaultApp.get('trust proxy')).toBe(0);
      expect(proxiedApp.get('trust proxy')).toBe(2);
    });

    it('echoes allowed CORS origin with credentials and rejects unlisted origins', async () => {
      const corsApp = createApp({
        env: loadEnv({
          NODE_ENV: 'test',
          CORS_ORIGIN: 'https://app.qgfinanceiro.com,https://admin.qgfinanceiro.com',
        }),
        repositories: createInMemoryM1Repositories(),
      });

      const allowed = await request(corsApp)
        .options('/api/v1/transactions')
        .set('Origin', 'https://app.qgfinanceiro.com')
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'Authorization,Content-Type,Idempotency-Key');

      expect(allowed.status).toBe(204);
      expect(allowed.headers['access-control-allow-origin']).toBe('https://app.qgfinanceiro.com');
      expect(allowed.headers['access-control-allow-credentials']).toBe('true');
      expect(allowed.headers['access-control-allow-headers']).toContain('Idempotency-Key');
      expect(allowed.headers['access-control-expose-headers']).toContain('Idempotency-Replayed');

      const rejected = await request(corsApp)
        .get('/health')
        .set('Origin', 'https://untrusted.invalid');

      expect(rejected.status).toBe(200);
      expect(rejected.headers['access-control-allow-origin']).toBeUndefined();
    });
  });
});
