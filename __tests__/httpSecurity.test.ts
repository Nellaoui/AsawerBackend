export {};

jest.mock('../models/User', () => ({ findById: jest.fn(), findOne: jest.fn(), updateOne: jest.fn() }));
jest.mock('../utils/customerPhoneService', () => ({ getRequireApp: jest.fn(async () => false), recordPhoneRequest: jest.fn() }));
jest.mock('../utils/emailInvite', () => jest.fn());

const http = require('http');
const express = require('../node_modules/express');
const cors = require('../node_modules/cors');
const User = require('../models/User');
const { corsDelegate, isAllowedOrigin, safetyHeaders } = require('../utils/httpSecurity');

process.env.JWT_SECRET = 'test-secret-test-secret-test-secret';

describe('which websites may call the API', () => {
  const host = 'asawerbackend.onrender.com';

  test.each([
    undefined,
    'https://asawerbackend.onrender.com',
    'https://asawer.expo.app',
    'https://asawer--preview1.expo.app',
    'http://localhost:8081'
  ])('allows %s', origin => expect(isAllowedOrigin(origin, host)).toBe(true));

  test.each([
    'https://evil.example',
    'https://asawer.expo.app.evil.example',
    'https://notasawer.expo.app',
    'http://asawer.expo.app',
    'null'
  ])('refuses %s', origin => expect(isAllowedOrigin(origin, host)).toBe(false));

  test('allows a website added in the settings', () => {
    process.env.CORS_ALLOWED_ORIGINS = 'https://shop.example/, https://b.example';
    expect(isAllowedOrigin('https://shop.example', host)).toBe(true);
    delete process.env.CORS_ALLOWED_ORIGINS;
  });
});

describe('the sign-in pages', () => {
  let server: any;
  let base: string;
  const signIn = (path: string, email: string, headers = {}) => fetch(`${base}/api/auth/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ email, password: 'guess' })
  });

  beforeAll(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const app = express();
    app.use(safetyHeaders);
    app.use(cors(corsDelegate));
    app.use(express.json());
    app.use('/api/auth', require('../routes/auth'));
    server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(() => new Promise(resolve => server.close(resolve)));

  const account = (email: string, right: boolean) => ({
    _id: 'id', email, name: 'Boss', role: 'admin', isAdmin: true, isActive: true, comparePassword: async () => right
  });

  test('stop password guessing on one account, on both pages, and leave others alone', async () => {
    User.findOne.mockImplementation(async ({ email }: any) => account(email, email === 'other@example.test'));
    for (let i = 0; i < 15; i += 1) {
      expect((await signIn(i % 2 ? 'login' : 'operations-login', 'boss@example.test')).status).toBe(400);
    }
    const blocked = await signIn('operations-login', 'BOSS@example.test');
    expect(blocked.status).toBe(429);
    expect((await blocked.json()).message).toMatch(/wait 15 minutes/);
    expect((await signIn('operations-login', 'other@example.test')).status).toBe(200);
  });

  test('never count correct passwords', async () => {
    User.findOne.mockImplementation(async ({ email }: any) => account(email, true));
    for (let i = 0; i < 20; i += 1) expect((await signIn('operations-login', 'busy@example.test')).status).toBe(200);
  });

  test('stop one visitor trying one password on many accounts', async () => {
    User.findOne.mockResolvedValue(null);
    const from = { 'cf-connecting-ip': '203.0.113.9' };
    for (let i = 0; i < 100; i += 1) await signIn('login', `user${i}@example.test`, from);
    expect((await signIn('login', 'last@example.test', from)).status).toBe(429);
    expect((await signIn('login', 'last@example.test', { 'cf-connecting-ip': '203.0.113.10' })).status).toBe(400);
  });

  test('send safety headers and no permission to unknown websites', async () => {
    const refused = await signIn('login', 'x@example.test', { Origin: 'https://evil.example' });
    expect(refused.headers.get('access-control-allow-origin')).toBeNull();
    expect(refused.headers.get('x-content-type-options')).toBe('nosniff');
    expect(refused.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    const allowed = await signIn('login', 'x@example.test', { Origin: 'https://asawer.expo.app' });
    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://asawer.expo.app');
  });

  test('no longer offer the public migration address', async () => {
    expect((await fetch(`${base}/api/auth/migrate-phone`)).status).toBe(404);
  });
});
