import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { authedFetch, installAuthFetchInterceptor } from '../authFetch';
import { authService } from '../authService';

function makeJwt(offsetSeconds: number, sub = 'user_123'): string {
  const payload = {
    sub,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + offsetSeconds,
  };
  const encoded = btoa(JSON.stringify(payload));
  return `header.${encoded}.signature`;
}

interface RecordedRequest {
  method: string;
  path: string;
  token: string | null;
}

interface Behavior {
  inventoryStatus: (token: string) => number;
  refreshStatus: number;
  refreshToken: string;
}

describe('authedFetch (real HTTP boundary)', () => {
  let server: Server;
  let baseUrl: string;
  let requests: RecordedRequest[] = [];
  let behavior: Behavior;

  const staleToken = makeJwt(-10);
  const validToken = makeJwt(3600, 'user_123');
  const refreshedToken = makeJwt(3600, 'user_123_refreshed');

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', baseUrl);
      const auth = req.headers.authorization;
      const token = auth?.startsWith('Bearer ') ? auth.slice(7) : null;
      requests.push({ method: req.method ?? 'GET', path: url.pathname, token });

      if (url.pathname === '/api/auth/refresh' && req.method === 'POST') {
        res.writeHead(behavior.refreshStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ accessToken: behavior.refreshToken }));
        return;
      }

      if (url.pathname === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (url.pathname === '/api/users/me/inventory' && req.method === 'GET') {
        const status = behavior.inventoryStatus(token ?? '');
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(status === 200 ? JSON.stringify([]) : JSON.stringify({ error: 'TOKEN_EXPIRED' }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'NOT_FOUND' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    (authService as unknown as { _apiUrl: string })._apiUrl = `${baseUrl}/api`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    requests = [];
    behavior = {
      inventoryStatus: () => 200,
      refreshStatus: 200,
      refreshToken: refreshedToken,
    };
    authService.clearSession();
    authService.setSession(validToken, { id: 'user_123', username: 'u1', email: 'u1@example.com' });
  });

  it('refreshes before sending when the bearer token is stale and never sends the stale token', async () => {
    authService.setSession(staleToken, { id: 'user_123', username: 'u1', email: 'u1@example.com' });
    behavior.inventoryStatus = (token) => (token === refreshedToken ? 200 : 401);

    const res = await authedFetch(`${baseUrl}/api/users/me/inventory`);

    expect(res.status).toBe(200);
    expect(requests.filter((r) => r.path === '/api/auth/refresh')).toHaveLength(1);
    const inventory = requests.filter((r) => r.path === '/api/users/me/inventory');
    expect(inventory).toHaveLength(1);
    expect(inventory[0].token).toBe(refreshedToken);
  });

  it('retries once after a 401 with a freshly refreshed token', async () => {
    let firstInventory = true;
    behavior.inventoryStatus = (token) => {
      if (token === validToken && firstInventory) {
        firstInventory = false;
        return 401;
      }
      return token === refreshedToken ? 200 : 401;
    };

    const res = await authedFetch(`${baseUrl}/api/users/me/inventory`);

    expect(res.status).toBe(200);
    expect(requests.filter((r) => r.path === '/api/auth/refresh')).toHaveLength(1);
    const inventory = requests.filter((r) => r.path === '/api/users/me/inventory');
    expect(inventory.map((r) => r.token)).toEqual([validToken, refreshedToken]);
  });

  it('clears the session and surfaces a reason when refresh fails after a 401', async () => {
    authService.setSession(validToken, { id: 'user_123', username: 'u1', email: 'u1@example.com' });
    behavior.inventoryStatus = () => 401;
    behavior.refreshStatus = 401;

    const reasonPromise = new Promise<string | null>((resolve) => {
      const listener = (event: Event) => {
        const detail = (event as CustomEvent<{ reason?: string }>).detail;
        resolve(detail?.reason ?? null);
        window.removeEventListener('auth:logout', listener);
      };
      window.addEventListener('auth:logout', listener);
    });

    const res = await authedFetch(`${baseUrl}/api/users/me/inventory`);

    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: 'SESSION_EXPIRED' });
    expect(authService.token).toBeNull();
    await expect(reasonPromise).resolves.toBe('Your session expired. Please sign in again.');
  });

  it('shares one refresh across concurrent 401s instead of rotating twice', async () => {
    behavior.inventoryStatus = (token) => (token === validToken ? 401 : 200);

    const [first, second] = await Promise.all([
      authedFetch(`${baseUrl}/api/users/me/inventory`),
      authedFetch(`${baseUrl}/api/users/me/inventory`),
    ]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(requests.filter((r) => r.path === '/api/auth/refresh')).toHaveLength(1);
    const inventory = requests.filter((r) => r.path === '/api/users/me/inventory');
    expect(inventory.filter((r) => r.token === validToken)).toHaveLength(2);
    expect(inventory.filter((r) => r.token === refreshedToken)).toHaveLength(2);
  });

  it('interceptor leaves headerless public requests untouched', async () => {
    installAuthFetchInterceptor();
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.status).toBe(200);
    expect(requests).toHaveLength(1);
    expect(requests[0].token).toBeNull();
  });
});