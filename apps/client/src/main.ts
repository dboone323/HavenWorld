import { HavenEngine } from './engine/HavenEngine';
import { SceneManager } from './engine/SceneManager';
import { createLoginScene } from './scenes/LoginScene';
import { createLobbyScene } from './scenes/LobbyScene';
import { createRoomScene } from './scenes/RoomScene';
import { mountLoginUI } from './ui/loginUI';
import { AvatarCustomizer } from './ui/AvatarCustomizer';
import { EmoteWheel } from './ui/EmoteWheel';
import { QuestHUD } from './ui/QuestHUD';
import { ShopModal } from './ui/ShopModal';
import { MarketplacePanel } from './ui/MarketplacePanel';
import { ClubPanel } from './clubs/ClubPanel';
import { LeaderboardPanel } from './ui/LeaderboardPanel';
import { DoorbellPrompt } from './ui/DoorbellPrompt';
import { TutorialOverlay } from './ui/TutorialOverlay';
import { FeedbackPanel } from './ui/FeedbackPanel';
import { MailboxPanel } from './ui/MailboxPanel';
import { PassportModal } from './passport/PassportModal';
import { PizzaScene } from './minigame/PizzaScene';
import { authService } from './services/auth';
import { installAuthFetchInterceptor } from './services/authFetch';
import { socketService } from './services/socket';
import { DailyLoginModal } from './ui/DailyLoginModal';
import { HelpModal } from './ui/HelpModal';
import { AccountSettingsPanel } from './ui/AccountSettingsPanel';
import { initPwa } from './ui/InstallPrompt';
import { ConnectionBanner } from './ui/ConnectionBanner';
import {
  showWebGLUnsupported,
  showContextLostOverlay,
  hideContextLostOverlay,
} from './ui/WebGLError';
import { SOCKET_EVENTS } from '@havenworld/shared';
import { showToast } from './ui/ToastNotification';
import { SERVER_URL } from './config';
import { AvatarContextMenu } from './ui/AvatarContextMenu';
import { debugLog } from './utils/debugLog';
import { AccessibilityManager } from './ui/AccessibilityManager';
import { StreamerModeManager } from './ui/StreamerModeManager';
import './style.css';

// ── Handle Email Verification Token redirect ──────────────────────────────
const urlParams = new URLSearchParams(window.location.search);
const verifyToken = urlParams.get('token');
if (verifyToken) {
  window.location.href = `${SERVER_URL}/api/auth/verify?token=${verifyToken}`;
}

// ── Boot ──────────────────────────────────────────────────────────────────
window.addEventListener('DOMContentLoaded', async () => {
  // Refresh-aware authenticated fetch: silent refresh before expiry and one
  // retry after a 401. Installed before any UI makes an authenticated call.
  installAuthFetchInterceptor();

  // Apply saved Accessibility settings (UI scale, colorblind filter, dyslexia font)
  AccessibilityManager.getInstance().applyToDOM();

  // Listen for Streamer Mode toggles to mask/unmask currency displays
  window.addEventListener('haven:streamer-mode', () => {
    const coinEl = document.getElementById('coin-amount');
    const gemEl = document.getElementById('gem-amount');
    if (coinEl) {
      const rawCoins = coinEl.dataset.rawCoins || coinEl.textContent || '0';
      coinEl.dataset.rawCoins = rawCoins;
      coinEl.textContent = StreamerModeManager.maskSensitiveText(rawCoins);
    }
    if (gemEl) {
      const rawGems = gemEl.dataset.rawGems || gemEl.textContent || '0';
      gemEl.dataset.rawGems = rawGems;
      gemEl.textContent = StreamerModeManager.maskSensitiveText(rawGems);
    }
  });

  // Login UI HTML form setup
  mountLoginUI();

  // PWA: register the service worker and offer the install prompt (Part 9A §2)
  initPwa();

  // Connection banner: surfaces socket reconnect attempts / failures.
  // Must exist before any socket activity (it listens for `socket:status`).
  new ConnectionBanner();

  // WebGL context loss: show the "graphics paused" overlay until the context
  // is restored (dispatched from HavenEngine via the Engine observables).
  window.addEventListener('haven:webgl-context-lost', showContextLostOverlay);
  window.addEventListener('haven:webgl-context-restored', hideContextLostOverlay);

  // Get Canvas and initialize Babylon Engine
  const canvas = document.getElementById('haven-canvas') as HTMLCanvasElement | null;
  if (!canvas) {
    debugLog.error('[HavenWorld] Canvas element #haven-canvas not found.');
    return;
  }

  let haven: HavenEngine;
  try {
    haven = await HavenEngine.getInstance(canvas);
  } catch (err) {
    // WebGL unsupported (or engine init failed): explain it instead of a
    // frozen canvas. HavenEngine throws a clear message for missing WebGL.
    const reason = err instanceof Error ? err.message : String(err);
    debugLog.error('[HavenWorld] Failed to initialize the 3D engine:', reason);
    showWebGLUnsupported(reason);
    return;
  }
  const sm = SceneManager.getInstance();

  // A failed refresh must leave a clean signed-out state with a visible
  // reason, not a 401 behind the world UI. Explicit logout (no reason) also
  // returns to the login screen; its own confirmation/warning follows.
  window.addEventListener('auth:logout', (event) => {
    const reason = (event as CustomEvent<{ reason?: string }>).detail?.reason;
    if (reason) {
      showToast({ icon: '⚠️', title: 'Signed out', subtitle: reason });
    }
    sm.switchTo('login').catch(debugLog.error);
  });

  // Explicit sign-out: local state is already final, but if the server could
  // not confirm the revocation the user must know the session may survive
  // elsewhere. Confirmed sign-outs stay quiet (the login screen is feedback).
  window.addEventListener('auth:signout-result', (event) => {
    const { confirmed, reason } = (event as CustomEvent<{
      confirmed: boolean;
      reason?: string;
    }>).detail;
    if (!confirmed) {
      showToast({
        icon: '⚠️',
        title: 'Signed out on this device',
        subtitle:
          reason ??
          'The server could not confirm sign-out. Your session may still be active elsewhere.',
      });
    }
  });

  window.__havenEngine = haven;
  window.__havenSceneManager = sm;
  window.__havenAuthService = authService;
  window.__havenSocket = socketService;
  window.__havenAvatarContextMenu = AvatarContextMenu;

  sm.register('login', createLoginScene);
  sm.register('lobby', createLobbyScene);
  sm.register('room', createRoomScene);

  // Avatar customizer (lazy init on first open)
  let customizer: AvatarCustomizer | null = null;

  document.getElementById('btn-avatar')?.addEventListener('click', () => {
    if (!customizer) {
      customizer = new AvatarCustomizer(authService.user?.avatar, (savedData) => {
        authService.updateAvatar(savedData);
      });
    }
    customizer.open();
  });

  // Phase 3 persistent UI controllers
  new EmoteWheel();
  new QuestHUD();
  const shopModal = new ShopModal();
  const passportModal = new PassportModal();
  const pizzaScene = new PizzaScene();

  document.getElementById('btn-shop')?.addEventListener('click', () => {
    shopModal.open().catch(debugLog.error);
  });

  document.getElementById('btn-passport')?.addEventListener('click', () => {
    passportModal.open().catch(debugLog.error);
  });

  document.getElementById('btn-pizza')?.addEventListener('click', () => {
    pizzaScene.open();
  });

  document.getElementById('btn-marketplace')?.addEventListener('click', () => {
    MarketplacePanel.open().catch(debugLog.error);
  });

  document.getElementById('btn-clubs')?.addEventListener('click', () => {
    ClubPanel.open().catch(debugLog.error);
  });

  document.getElementById('btn-leaderboard')?.addEventListener('click', () => {
    LeaderboardPanel.open().catch(debugLog.error);
  });

  document.getElementById('btn-tutorial')?.addEventListener('click', () => {
    TutorialOverlay.open().catch(debugLog.error);
  });

  document.getElementById('btn-feedback')?.addEventListener('click', () => {
    FeedbackPanel.show();
  });

  document.getElementById('btn-mailbox')?.addEventListener('click', () => {
    MailboxPanel.show();
  });

  document.getElementById('btn-help')?.addEventListener('click', () => {
    HelpModal.toggle();
  });

  window.addEventListener('keydown', (e) => {
    const targetTag = (e.target as HTMLElement)?.tagName?.toLowerCase();
    if (targetTag === 'input' || targetTag === 'textarea' || (e.target as HTMLElement)?.isContentEditable) {
      return;
    }
    if (e.key === '?' || (e.shiftKey && e.key === '/') || e.key === 'F1') {
      e.preventDefault();
      HelpModal.toggle();
    }
  });

  // §3d — first-run onboarding nudge (once per session, dismissible)
  window.setTimeout(() => { TutorialOverlay.maybeAutoOpen().catch(debugLog.error); }, 4000);
  window.addEventListener('auth:login', () => {
    window.setTimeout(() => { TutorialOverlay.maybeAutoOpen().catch(debugLog.error); }, 1500);
  });

  // §3f — private loft rejected on join: offer the doorbell instead of a dead end
  socketService.on<{ code?: string; message?: string; roomId?: string }>(
    SOCKET_EVENTS.AUTH_ERROR,
    (err) => {
      if (err?.code === 'FORBIDDEN_PRIVATE_LOFT' && err.roomId) {
        DoorbellPrompt.show(err.roomId);
      }
    }
  );

  // ── In-game navigation buttons ──────────────────────────────────────────
  // Fast travel to Haven Park
  document.getElementById('btn-park')?.addEventListener('click', () => {
    sm.switchTo('room', { roomId: 'room-park' }).catch(debugLog.error);
  });

  // Return to personal loft
  document.getElementById('btn-my-loft')?.addEventListener('click', () => {
    const loftId = authService.user?.personalRoom?.id;
    if (loftId) {
      sm.switchTo('room', { roomId: loftId }).catch(debugLog.error);
    }
  });

  // Open travel / lofts directory
  document.getElementById('btn-browse-lofts')?.addEventListener('click', () => {
    sm.switchTo('lobby').catch(debugLog.error);
  });

  // Logout handler. The auth:logout listener owns navigation to the login
  // screen so every sign-out path (button, expiry, account deletion, socket
  // restart) lands in one place. Local state/socket are cleared by the service.
  const handleLogout = () => {
    authService.logout();
    customizer?.dispose();
    customizer = null;
  };

  document.getElementById('btn-nav-logout')?.addEventListener('click', handleLogout);

  // ── Sanctuary Dock & Quick Actions ────────────────────
  document.getElementById('btn-quick-shop-coins')?.addEventListener('click', () => {
    shopModal.open().catch(debugLog.error);
  });

  document.getElementById('btn-quick-shop-gems')?.addEventListener('click', () => {
    shopModal.open().catch(debugLog.error);
  });

  document.getElementById('btn-daily-gift')?.addEventListener('click', () => {
    DailyLoginModal.tryShow(true).catch(debugLog.error);
  });

  document.getElementById('btn-toggle-chat')?.addEventListener('click', () => {
    document.getElementById('chat-panel')?.classList.toggle('hidden');
  });

  document.getElementById('btn-toggle-dm')?.addEventListener('click', async () => {
    const { DirectMessagePanel } = await import('./ui/DirectMessagePanel');
    const panel = DirectMessagePanel.getInstance() || new DirectMessagePanel();
    panel.toggle();
  });

  document.getElementById('chk-room-lock')?.addEventListener('change', (e) => {
    const isLocked = (e.target as HTMLInputElement).checked;
    const roomId = window.__havenRoomId;
    if (roomId) {
      socketService.emit(SOCKET_EVENTS.SET_ROOM_PRIVACY, {
        roomId,
        mode: isLocked ? 'LOCKED' : 'PUBLIC',
      });
    }
  });

  document.getElementById('btn-account-settings')?.addEventListener('click', () => {
    AccountSettingsPanel.show();
  });

  // ── Phase 3B: World-wide notifications (scene-independent) ─────────────────
  // Global events / server alerts arrive as SERVER_ALERT broadcasts.
  socketService.on<{
    type?: string; title?: string; message?: string; description?: string; multiplier?: number;
  }>(SOCKET_EVENTS.SERVER_ALERT, (alert) => {
    const body = alert.description || alert.message || '';
    const mult = typeof alert.multiplier === 'number' && alert.multiplier > 1
      ? ` (x${alert.multiplier})`
      : '';
    showToast({
      icon: '📢',
      title: alert.title || 'Server Alert',
      subtitle: `${body}${mult}`,
      durationMs: 6000,
    });
  });

  socketService.on<{ senderId?: string; message?: string; itemId?: string }>(
    SOCKET_EVENTS.PARCEL_ARRIVED,
    (p) => {
      showToast({
        icon: '📦',
        title: 'A parcel has arrived!',
        subtitle: p.message || (p.itemId ? `Contains: ${p.itemId}` : 'Check your inventory'),
      });
    }
  );

  socketService.on<{ secretName?: string; roomId?: string }>(
    SOCKET_EVENTS.SECRET_ROOM_DISCOVERED,
    (s) => {
      showToast({
        icon: '🗝️',
        title: 'Secret Room Discovered!',
        subtitle: s.secretName || 'A hidden door just opened somewhere…',
        durationMs: 6000,
      });
    }
  );

  socketService.on<{ nodeName?: string; material?: string; quantity?: number }>(
    SOCKET_EVENTS.GATHERING_RESULT,
    (g) => {
      showToast({
        icon: '🌿',
        title: `Gathered from ${g.nodeName || 'a node'}`,
        subtitle: `+${g.quantity ?? 1} ${g.material ?? 'materials'}`,
        durationMs: 3000,
      });
    }
  );

  // ── Initial scene routing based on auth ──────────────────────────────────
  try {
    const user = await authService.me();
    if (user) {
      const loftId = user.personalRoom?.id;
      if (loftId) {
        await sm.switchTo('room', { roomId: loftId });
      } else {
        await sm.switchTo('lobby');
      }
    } else {
      await sm.switchTo('login');
    }
  } catch {
    await sm.switchTo('login');
  }
});
