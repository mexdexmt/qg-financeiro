import request from 'supertest';
import { createApp } from '../../src/app';

const ISO_UTC_TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function assertValidRecentIsoTimestamp(value: unknown, beforeMs: number, afterMs: number): void {
  expect(typeof value).toBe('string');
  if (typeof value !== 'string') {
    throw new Error('Expected timestamp to be a string');
  }

  expect(value).toMatch(ISO_UTC_TIMESTAMP_REGEX);
  const parsedMs = Date.parse(value);
  expect(Number.isNaN(parsedMs)).toBe(false);
  expect(new Date(parsedMs).toISOString()).toBe(value);
  expect(parsedMs).toBeGreaterThanOrEqual(beforeMs - 1_000);
  expect(parsedMs).toBeLessThanOrEqual(afterMs + 1_000);
}

describe('M0 Express App Smoke Tests', () => {
  const app = createApp();

  describe('GET /health (US-001 / BR-001 / BR-004)', () => {
    it('returns 200 OK with service metadata and a valid ISO-8601 UTC timestamp', async () => {
      const beforeMs = Date.now();
      const response = await request(app).get('/health');
      const afterMs = Date.now();

      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toMatch(/application\/json/i);

      const body = response.body as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(['service', 'status', 'timestamp']);
      expect(body['status']).toBe('ok');
      expect(body['service']).toBe('qg-financeiro');
      assertValidRecentIsoTimestamp(body['timestamp'], beforeMs, afterMs);
    });
  });

  describe('GET /health/ready (US-002 / BR-002..BR-004)', () => {
    it('returns 200 ready with database up and Cache-Control: no-store when DB check succeeds', async () => {
      const checkDb = jest.fn<Promise<boolean>, []>().mockResolvedValue(true);
      const readyApp = createApp({ checkDb });

      const beforeMs = Date.now();
      const response = await request(readyApp).get('/health/ready');
      const afterMs = Date.now();

      expect(checkDb).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toMatch(/application\/json/i);
      expect(response.headers['cache-control']).toBe('no-store');

      const body = response.body as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(['checks', 'service', 'status', 'timestamp']);
      expect(body['status']).toBe('ready');
      expect(body['service']).toBe('qg-financeiro');
      expect(body['checks']).toEqual({ database: 'up' });
      assertValidRecentIsoTimestamp(body['timestamp'], beforeMs, afterMs);
    });

    it('returns 503 not_ready with database down when DB check resolves false', async () => {
      const checkDb = jest.fn<Promise<boolean>, []>().mockResolvedValue(false);
      const downApp = createApp({ checkDb });

      const beforeMs = Date.now();
      const response = await request(downApp).get('/health/ready');
      const afterMs = Date.now();

      expect(checkDb).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(503);
      expect(response.headers['content-type']).toMatch(/application\/json/i);
      expect(response.headers['cache-control']).toBe('no-store');

      const body = response.body as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(['checks', 'service', 'status', 'timestamp']);
      expect(body['status']).toBe('not_ready');
      expect(body['service']).toBe('qg-financeiro');
      expect(body['checks']).toEqual({ database: 'down' });
      assertValidRecentIsoTimestamp(body['timestamp'], beforeMs, afterMs);
    });

    it('returns 503 not_ready without leaking credentials, hosts, or SQL errors when DB check throws (BR-004)', async () => {
      const sensitiveError = new Error(
        'ECONNREFUSED postgresql://qg_app:SuperSecretProdPass99@10.20.30.40:5432/qg_financeiro (SQLSTATE 08006)',
      );
      const checkDb = jest.fn<Promise<boolean>, []>().mockRejectedValue(sensitiveError);
      const throwingApp = createApp({ checkDb });

      const response = await request(throwingApp).get('/health/ready');

      expect(checkDb).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(503);
      expect(response.headers['content-type']).toMatch(/application\/json/i);
      expect(response.headers['cache-control']).toBe('no-store');

      const body = response.body as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(['checks', 'service', 'status', 'timestamp']);
      expect(body['status']).toBe('not_ready');
      expect(body['service']).toBe('qg-financeiro');
      expect(body['checks']).toEqual({ database: 'down' });

      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain('SuperSecretProdPass99');
      expect(serialized).not.toContain('10.20.30.40');
      expect(serialized).not.toContain('postgresql://');
      expect(serialized).not.toContain('ECONNREFUSED');
      expect(serialized).not.toContain('SQLSTATE');
      expect(serialized).not.toContain('stack');
    });
  });

  describe('HTTP Security Headers (Helmet & Express Hardening)', () => {
    it('suppresses x-powered-by and emits baseline Helmet security headers on GET /health', async () => {
      const response = await request(app).get('/health');

      expect(response.status).toBe(200);
      expect(response.headers['x-powered-by']).toBeUndefined();
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['x-frame-options']).toBe('SAMEORIGIN');
      expect(response.headers['x-dns-prefetch-control']).toBe('off');
      expect(response.headers['referrer-policy']).toBe('no-referrer');
      expect(response.headers['content-security-policy']).toEqual(expect.any(String));
      expect(String(response.headers['content-security-policy']).length).toBeGreaterThan(0);
    });
  });

  describe('Fallback 404 Handler', () => {
    it('returns 404 NOT_FOUND JSON envelope for unknown GET routes', async () => {
      const response = await request(app).get('/does-not-exist');

      expect(response.status).toBe(404);
      expect(response.headers['content-type']).toMatch(/application\/json/i);
      expect(response.headers['x-powered-by']).toBeUndefined();
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.body).toEqual({
        error: 'NOT_FOUND',
        message: expect.any(String),
      });

      const body = response.body as { error: string; message: string };
      expect(body.message.trim().length).toBeGreaterThan(0);
    });

    it('returns 404 NOT_FOUND JSON envelope for unknown non-GET routes', async () => {
      const response = await request(app).post('/does-not-exist').send({});

      expect(response.status).toBe(404);
      expect(response.headers['content-type']).toMatch(/application\/json/i);
      expect(response.body).toEqual({
        error: 'NOT_FOUND',
        message: expect.any(String),
      });
    });
  });
});
