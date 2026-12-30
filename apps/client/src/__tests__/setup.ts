// Clean up any DOM nodes rendered during the previous test
import { afterEach } from 'vitest';

afterEach(() => {
  if (typeof document !== 'undefined') {
    document.body.innerHTML = '';
  }
});

// jsdom does not implement ResizeObserver — provide a real class implementation
class ResizeObserverPolyfill {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = ResizeObserverPolyfill as unknown as typeof ResizeObserver;
}

// jsdom doesn't provide a complete localStorage implementation in all modes
const store: Record<string, string> = {};
const localStorageImpl = {
  getItem: (key: string) => store[key] ?? null,
  setItem: (key: string, value: string) => {
    store[key] = String(value);
  },
  removeItem: (key: string) => {
    delete store[key];
  },
  clear: () => {
    Object.keys(store).forEach((k) => delete store[k]);
  },
  key: (index: number) => Object.keys(store)[index] ?? null,
  get length() {
    return Object.keys(store).length;
  },
} as Storage;
(globalThis as Record<string, unknown>).localStorage = localStorageImpl;

// jsdom doesn't support matchMedia — provide a real MediaQueryList implementation
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string): MediaQueryList => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }),
});

// ─── #132: Require a confirmed reset before browser fixture tests ───────────
// Block test start on transport or status failure: the socket fixture must reach a
// confirmed state (connected/disconnected/reconnect_failed) before any test runs,
// and setup failures must be distinguishable from teardown/assertion failures.
// Does not affect live services: this is an isolated test-fixture gate only.
// ─────────────────────────────────────────────────────────────────────────────
import { beforeAll } from 'vitest';
import { socketService } from '../services/socket';

const CONFIRMED_STATUSES = new Set(['connected', 'disconnected', 'reconnect_failed']);

beforeAll(async () => {
  // Allow the socket transport a bounded window to reach a confirmed status.
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const status = socketService.status;
    if (status && CONFIRMED_STATUSES.has(status.status)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  // Setup failure: throw here so the suite fails at setup, never as a teardown/assertion result.
  const status = socketService.status;
  if (!status || !CONFIRMED_STATUSES.has(status.status)) {
    throw new Error(
      `[#132] Browser fixture blocked: transport/status not confirmed before test start (got: ${status?.status ?? 'none'}).`,
    );
  }
});
