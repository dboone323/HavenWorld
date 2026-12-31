import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import { FurnitureManager } from '../FurnitureManager';
import { RoomEditor } from '../RoomEditor';
import { authService } from '../../services/authService';
import { installAuthFetchInterceptor } from '../../services/authFetch';

function makeJwt(offsetSeconds: number): string {
  const payload = {
    sub: 'user-decorator-1',
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + offsetSeconds,
  };
  const encoded = btoa(JSON.stringify(payload));
  return `header.${encoded}.signature`;
}

/**
 * Regression: the decorator inventory used to read authService.token directly,
 * so after the access token expired it sent the stale bearer and showed
 * "Failed to load inventory (401)" behind a signed-in UI. The authenticated
 * fetch wrapper must refresh before sending and retry once.
 *
 * window.fetch is mocked at the test boundary (the real HTTP boundary the
 * interceptor wraps); production code makes no network mocks.
 */
describe('RoomEditor decorator inventory refresh', () => {
  let engine: NullEngine;
  let scene: Scene;
  let furnitureManager: FurnitureManager;
  let editor: RoomEditor;
  let inventoryTokens: Array<string | null> = [];
  let refreshCount = 0;

  const staleToken = makeJwt(-10);
  const freshToken = makeJwt(3600);
  const originalFetch = window.fetch;

  beforeEach(() => {
    inventoryTokens = [];
    refreshCount = 0;

    window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const token = headers.get('Authorization')?.replace(/^Bearer /, '') ?? null;

      if (url.includes('/api/auth/refresh')) {
        refreshCount += 1;
        return new Response(JSON.stringify({ accessToken: freshToken }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.includes('/api/users/me/inventory')) {
        inventoryTokens.push(token);
        if (token === staleToken) {
          return new Response(JSON.stringify({ error: 'TOKEN_EXPIRED' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify([
            {
              id: 'inv-1',
              itemId: 'furniture-chair',
              name: 'Wooden Chair',
              assetUrl: '/assets/furniture/chair.glb',
              quantity: 1,
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    // Install after the mock so the interceptor wraps the test boundary.
    installAuthFetchInterceptor();

    engine = new NullEngine();
    scene = new Scene(engine);
    furnitureManager = new FurnitureManager(scene, 'user-decorator-1');
    editor = new RoomEditor(scene, furnitureManager, 'room-test-101', 0, () => {});
  });

  afterEach(() => {
    window.fetch = originalFetch;
    editor?.dispose();
    furnitureManager?.clear();
    scene?.dispose();
    engine?.dispose();
  });

  it('refreshes the stale access token and renders inventory instead of 401', async () => {
    authService.setSession(staleToken, {
      id: 'user-decorator-1',
      username: 'decorator',
      email: 'decorator@example.com',
    });

    editor.enterEditMode();

    const list = await waitForInventory();
    expect(list).not.toContain('Failed to load inventory');
    expect(list).toContain('Wooden Chair');
    expect(refreshCount).toBe(1);
    // The stale token must never reach the inventory endpoint; the wrapper
    // refreshes before sending and the retry uses the fresh token.
    expect(inventoryTokens).toEqual([freshToken]);
  });
});

async function waitForInventory(): Promise<string> {
  const start = Date.now();
  while (Date.now() - start < 5000) {
    const text = document.getElementById('editor-inventory-list')?.textContent ?? '';
    if (!text.includes('Loading inventory')) return text;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('timed out waiting for decorator inventory');
}