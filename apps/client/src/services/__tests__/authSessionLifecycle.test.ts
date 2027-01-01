import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { AuthService, AuthUser } from '../authService';
import { socketService } from '../socket';

// ─── Real HTTP test double (network timing only; no production mocks) ─────────

interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

type Handler = (req: RecordedRequest, res: ServerResponse) => void | Promise<void>;

let server: Server;
let apiUrl: string;
let handlers: Array<{ method: string; path: string; run: Handler }> = [];
let recorded: RecordedRequest[] = [];

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify(body));
}

function enqueue(
  method: string,
  path: string,
  status: number,
  body: unknown,
  delayMs = 0
): void {
  handlers.push({
    method,
    path,
    run: (_req, res) => {
      const send = () => sendJson(res, status, body);
      if (delayMs > 0) setTimeout(send, delayMs);
      else send();
    },
  });
}

function enqueueGate(
  method: string,
  path: string,
  status: number,
  body: unknown,
  gate: Promise<void>
): void {
  handlers.push({
    method,
    path,
    run: (_req, res) => {
      gate.then(() => sendJson(res, status, body));
    },
  });
}

function makeJwt(offsetSeconds: number, sub = 'user_123'): string {
  const payload = {
    sub,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + offsetSeconds,
  };
  const encoded = btoa(JSON.stringify(payload));
  return `header.${encoded}.signature`;
}

const userA: AuthUser = { id: 'user_a', username: 'usera', email: 'a@example.com' };
const userB: AuthUser = { id: 'user_b', username: 'userb', email: 'b@example.com' };
const tokenA = makeJwt(3600, 'user_a');
const tokenB = makeJwt(3600, 'user_b');

const tick = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition not reached in time');
    await tick(5);
  }
}

function pathOf(url: string): string {
  return new URL(url, 'http://localhost').pathname;
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let rawBody = '';
    req.on('data', (chunk) => {
      rawBody += chunk;
    });
    req.on('end', () => {
      const rec: RecordedRequest = {
        method: req.method || 'GET',
        url: req.url || '/',
        headers: req.headers,
        body: rawBody,
      };
      recorded.push(rec);
      const path = pathOf(rec.url);
      const index = handlers.findIndex((h) => h.method === rec.method && h.path === path);
      if (index >= 0) {
        // Consume the handler so queued responses are dispatched in order.
        handlers.splice(index, 1)[0].run(rec, res);
      } else {
        sendJson(res, 200, { ok: true });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  apiUrl = `http://127.0.0.1:${addr.port}/api`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  handlers = [];
  recorded = [];
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  socketService.disconnect();
});

describe('AuthService session generation (issue #125)', () => {
  it('(1) a refresh already in flight is dropped by sign-out and cannot restore the session', async () => {
    const service = new AuthService(apiUrl);
    enqueue('POST', '/api/auth/login', 200, { accessToken: tokenA, user: userA });
    enqueue('POST', '/api/auth/logout', 200, { ok: true });

    await service.login('a@example.com', 'pass');
    expect(service.token).toBe(tokenA);

    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => (releaseRefresh = resolve));
    enqueueGate('POST', '/api/auth/refresh', 200, { accessToken: tokenA, user: userA }, refreshGate);

    const refreshPromise = service.refresh();
    await until(() => recorded.some((r) => pathOf(r.url) === '/api/auth/refresh'));

    // Sign out while the refresh is still in flight; the server logout is
    // instant, but the local sign-out must not wait for it.
    await service.logout();

    expect(service.token).toBeNull();
    expect(service.user).toBeNull();

    releaseRefresh();
    expect(await refreshPromise).toBe(false);
    // A new refresh after sign-out is suppressed outright.
    expect(await service.refresh()).toBe(false);
    expect(service.token).toBeNull();
    expect(service.user).toBeNull();
  });

  it('(2) offline sign-out is immediate on the client and socket, and reports unconfirmed revocation', async () => {
    const service = new AuthService(apiUrl);
    enqueue('POST', '/api/auth/login', 200, { accessToken: tokenA, user: userA });
    await service.login('a@example.com', 'pass');

    // A real socket object, driven to the connected state without a server.
    socketService.connect();
    socketService.simulateHandshakeComplete();
    expect(socketService.connected).toBe(true);

    let releaseLogout!: () => void;
    const logoutGate = new Promise<void>((resolve) => (releaseLogout = resolve));
    enqueueGate('POST', '/api/auth/logout', 500, { error: 'offline' }, logoutGate);

    const results: Array<{ confirmed: boolean; reason?: string }> = [];
    const onResult = (event: Event) =>
      results.push((event as CustomEvent<{ confirmed: boolean; reason?: string }>).detail);
    window.addEventListener('auth:signout-result', onResult);

    const logoutPromise = service.logout();

    // While the server request is still pending, local state and the socket
    // must already be signed out.
    await tick(50);
    expect(service.token).toBeNull();
    expect(service.user).toBeNull();
    expect(socketService.connected).toBe(false);

    releaseLogout();
    await logoutPromise;

    expect(results.at(-1)).toMatchObject({ confirmed: false });
    expect(results.at(-1)?.reason).toMatch(/could not confirm sign-out/i);
    window.removeEventListener('auth:signout-result', onResult);
  });

  it('(3) a late login A response cannot overwrite the newer account B', async () => {
    const service = new AuthService(apiUrl);
    enqueue('POST', '/api/auth/login', 200, { accessToken: tokenA, user: userA }, 200);
    enqueue('POST', '/api/auth/login', 200, { accessToken: tokenB, user: userB }, 0);

    const loginA = service.login('a@example.com', 'pass');
    await tick(30);
    const loginB = service.login('b@example.com', 'pass');

    const [resultA, resultB] = await Promise.all([loginA, loginB]);

    expect(resultB?.username).toBe('userb');
    expect(service.token).toBe(tokenB);
    expect(service.user?.username).toBe('userb');
    // A's late response must not have replaced B's credentials/user.
    expect(service.token).not.toBe(tokenA);
    expect(resultA?.username).not.toBe('usera');
  });

  it('(4) delayed refresh from account A is dropped by the newer account B', async () => {
    const service = new AuthService(apiUrl);
    enqueue('POST', '/api/auth/login', 200, { accessToken: tokenA, user: userA }, 0);
    enqueue('POST', '/api/auth/login', 200, { accessToken: tokenB, user: userB }, 0);

    await service.login('a@example.com', 'pass');
    expect(service.token).toBe(tokenA);

    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => (releaseRefresh = resolve));
    enqueueGate('POST', '/api/auth/refresh', 200, { accessToken: tokenA, user: userA }, refreshGate);

    const refreshPromise = service.refresh();
    await until(() => recorded.some((r) => pathOf(r.url) === '/api/auth/refresh'));

    await service.login('b@example.com', 'pass');
    expect(service.token).toBe(tokenB);
    expect(service.user?.username).toBe('userb');

    releaseRefresh();
    expect(await refreshPromise).toBe(false);
    expect(service.token).toBe(tokenB);
    expect(service.user?.username).toBe('userb');
  });

  it('(5) normal sign-in and confirmed sign-out still works', async () => {
    const service = new AuthService(apiUrl);
    enqueue('POST', '/api/auth/login', 200, { accessToken: tokenA, user: userA });
    enqueue('POST', '/api/auth/logout', 200, { ok: true });

    const user = await service.login('a@example.com', 'pass');
    expect(user?.username).toBe('usera');
    expect(service.token).toBe(tokenA);
    expect(service.isAuthenticated()).toBe(true);

    const results: Array<{ confirmed: boolean }> = [];
    const onResult = (event: Event) =>
      results.push((event as CustomEvent<{ confirmed: boolean }>).detail);
    window.addEventListener('auth:signout-result', onResult);

    await service.logout();

    expect(service.token).toBeNull();
    expect(service.user).toBeNull();
    expect(service.isAuthenticated()).toBe(false);
    expect(results.at(-1)?.confirmed).toBe(true);
    const logoutReq = recorded.find((r) => pathOf(r.url) === '/api/auth/logout');
    expect(logoutReq?.method).toBe('POST');
    window.removeEventListener('auth:signout-result', onResult);
  });
});