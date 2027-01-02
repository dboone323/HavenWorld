import { createServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import type { Socket } from 'socket.io-client';
import { SOCKET_EVENTS } from '@havenworld/shared';
import { ItemCategory } from '@prisma/client';
import { registerSocketHandlers } from '../../src/sockets';
import { prisma } from '../../src/prisma';
import { truncateAllTables } from '../helpers/dbHelpers';
import { createTestUser, createTestItem, createTestRoom } from '../helpers/factories';
import { createAuthenticatedSocket, waitForEvent, closeAllSockets } from '../helpers/socketHelpers';

interface AnyEvent {
  event: string;
  data: any;
}

/**
 * Resolves with the first event from `events`, or rejects on timeout. Used so a
 * rejected duplicate admission (AUTH_ERROR) is a clear assertion failure
 * instead of a silent 5s timeout waiting for a ROOM_STATE that never comes.
 */
function waitForAny(socket: Socket, events: string[], timeoutMs: number): Promise<AnyEvent> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for ${events.join(' | ')} after ${timeoutMs}ms`));
    }, timeoutMs);

    const handlers: Array<[string, (data: any) => void]> = [];
    const cleanup = () => {
      clearTimeout(timer);
      for (const [event, handler] of handlers) socket.off(event, handler);
    };
    for (const event of events) {
      const handler = (data: any) => {
        cleanup();
        resolve({ event, data });
      };
      socket.on(event, handler);
      handlers.push([event, handler]);
    }
  });
}

async function seedRoom(
  ownerId: string,
  opts: { maxOccupants: number; furnitureCount: number }
): Promise<{ room: Awaited<ReturnType<typeof createTestRoom>>; item: Awaited<ReturnType<typeof createTestItem>> }> {
  const room = await createTestRoom(ownerId, { name: 'Resync Loft', maxOccupants: opts.maxOccupants });
  const item = await createTestItem({
    name: 'Test Chair',
    category: ItemCategory.FURNITURE,
    spriteKey: 'chair',
    price: 0,
  });
  for (let i = 0; i < opts.furnitureCount; i++) {
    await prisma.roomFurniture.create({
      data: {
        roomId: room.id,
        itemId: item.id,
        placedBy: ownerId,
        x: i,
        y: 0,
        z: 0,
        rotation: 0,
      },
    });
  }
  return { room, item };
}

describe('Room state on repeated admission (#128)', () => {
  let httpServer: ReturnType<typeof createServer>;
  let ioServer: SocketIOServer;
  let serverUrl: string;
  let sockets: Socket[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    httpServer = createServer();
    ioServer = new SocketIOServer(httpServer, { cors: { origin: '*' } });
    registerSocketHandlers(ioServer);
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    serverUrl = `http://localhost:${(httpServer.address() as { port: number }).port}`;
  });

  afterEach(async () => {
    await closeAllSockets(sockets);
    sockets = [];
    // Give disconnect handlers time to clean presence before truncating.
    await new Promise((resolve) => setTimeout(resolve, 200));
    await truncateAllTables();
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    ioServer.close();
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  async function makeUser(prefix: string) {
    const user = await createTestUser({
      username: `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`,
      email: `${prefix}_${Date.now()}@test.local`,
    });
    createdUserIds.push(user.id);
    return user;
  }

  it('re-sending auth:join on the same connection/room is one admission and keeps furniture and capacity', async () => {
    // Non-owner in a room already at its max occupant capacity: a repeated
    // auth:join must be treated as the existing admission, not a new one.
    const owner = await makeUser('resync_owner');
    const occupant = await makeUser('resync_occupant');
    const { room } = await seedRoom(owner.id, { maxOccupants: 1, furnitureCount: 3 });

    const socket = await createAuthenticatedSocket(serverUrl, occupant.id, sockets, {
      username: occupant.username,
    });
    socket.emit(SOCKET_EVENTS.AUTH_JOIN, { roomId: room.id });

    const first = await waitForEvent(socket, SOCKET_EVENTS.ROOM_STATE, 5000);
    expect(first.roomId).toBe(room.id);
    expect(first.furniture).toHaveLength(3);
    expect(first.players).toHaveLength(1);
    expect(first.players[0].id).toBe(occupant.id);

    // The client emits auth:join twice on first connect (queued initial join
    // plus the connected-status resync). The second must not re-admit, must
    // not hit the capacity check against the existing occupant, and must
    // preserve the room's cached furniture.
    socket.emit(SOCKET_EVENTS.AUTH_JOIN, { roomId: room.id });
    const second = await waitForAny(socket, [SOCKET_EVENTS.ROOM_STATE, SOCKET_EVENTS.AUTH_ERROR], 5000);

    expect(second.event).toBe(SOCKET_EVENTS.ROOM_STATE);
    expect(second.data.furniture).toHaveLength(3);
    expect(second.data.players).toHaveLength(1);
    expect(second.data.players[0].id).toBe(occupant.id);
    expect(second.data.roomId).toBe(room.id);
  });

  it('repeated auth:join on a non-full solo room discards the cached furniture', async () => {
    // Non-owner, room not at capacity: the duplicate passes the capacity
    // check, but the leave/re-join still deletes the room (this socket is
    // the last occupant) and rebuilds it with empty furniture.
    const owner = await makeUser('resync_owner3');
    const occupant = await makeUser('resync_occupant3');
    const { room } = await seedRoom(owner.id, { maxOccupants: 20, furnitureCount: 3 });

    const socket = await createAuthenticatedSocket(serverUrl, occupant.id, sockets, {
      username: occupant.username,
    });
    socket.emit(SOCKET_EVENTS.AUTH_JOIN, { roomId: room.id });

    const first = await waitForEvent(socket, SOCKET_EVENTS.ROOM_STATE, 5000);
    expect(first.furniture).toHaveLength(3);
    expect(first.players).toHaveLength(1);

    socket.emit(SOCKET_EVENTS.AUTH_JOIN, { roomId: room.id });
    const second = await waitForAny(socket, [SOCKET_EVENTS.ROOM_STATE, SOCKET_EVENTS.AUTH_ERROR], 5000);

    expect(second.event).toBe(SOCKET_EVENTS.ROOM_STATE);
    expect(second.data.furniture).toHaveLength(3);
    expect(second.data.players).toHaveLength(1);
  });

  it('preserves furniture across disconnect/reconnect and does not re-admit the reconnected socket', async () => {
    const owner = await makeUser('resync_owner2');
    const leaver = await makeUser('resync_leaver');
    const stay = await makeUser('resync_stay');
    const { room } = await seedRoom(owner.id, { maxOccupants: 2, furnitureCount: 3 });

    const staySocket = await createAuthenticatedSocket(serverUrl, stay.id, sockets, {
      username: stay.username,
    });
    staySocket.emit(SOCKET_EVENTS.AUTH_JOIN, { roomId: room.id });
    const stayResult = await waitForAny(staySocket, [SOCKET_EVENTS.ROOM_STATE, SOCKET_EVENTS.AUTH_ERROR, SOCKET_EVENTS.ERROR], 5000);
    expect(stayResult.event).toBe(SOCKET_EVENTS.ROOM_STATE);
    const stayState = stayResult.data;
    expect(stayState.furniture).toHaveLength(3);
    expect(stayState.players).toHaveLength(1);

    const leaverSocket = await createAuthenticatedSocket(serverUrl, leaver.id, sockets, {
      username: leaver.username,
    });
    leaverSocket.emit(SOCKET_EVENTS.AUTH_JOIN, { roomId: room.id });
    const leaverResult = await waitForAny(leaverSocket, [SOCKET_EVENTS.ROOM_STATE, SOCKET_EVENTS.AUTH_ERROR, SOCKET_EVENTS.ERROR], 5000);
    expect(leaverResult.event).toBe(SOCKET_EVENTS.ROOM_STATE);
    const leaverState = leaverResult.data;
    expect(leaverState.furniture).toHaveLength(3);
    expect(leaverState.players).toHaveLength(2);

    const joinsAfterReconnect: string[] = [];
    staySocket.on(SOCKET_EVENTS.ROOM_PLAYER_JOINED, (player: { id: string }) => {
      if (player?.id === leaver.id) joinsAfterReconnect.push(player.id);
    });

    // Clean disconnect: wait until the room roster has actually dropped the
    // leaver so the reconnect starts from a settled admission.
    leaverSocket.disconnect();
    await waitForEvent(
      staySocket,
      SOCKET_EVENTS.ROOM_PLAYER_LEFT,
      5000
    ).then((left) => {
      expect(left.playerId).toBe(leaver.id);
    });

    // Reconnect with a new connection and rejoin.
    const reconnected = await createAuthenticatedSocket(serverUrl, leaver.id, sockets, {
      username: leaver.username,
    });
    reconnected.emit(SOCKET_EVENTS.AUTH_JOIN, { roomId: room.id });
    const reconnectedState = await waitForEvent(reconnected, SOCKET_EVENTS.ROOM_STATE, 5000);
    expect(reconnectedState.furniture).toHaveLength(3);
    expect(reconnectedState.players).toHaveLength(2);
    expect(reconnectedState.players.find((p: { id: string }) => p.id === leaver.id)).toBeDefined();

    // The client's resync duplicate on the reconnected socket must not be a
    // second admission, must not hit the full-room capacity check, and must
    // not emit a duplicate ROOM_PLAYER_JOINED to the other occupant.
    // The server sends ROOM_STATE to the rejoining user before broadcasting
    // ROOM_PLAYER_JOINED to the room, so wait for that broadcast before
    // taking the single-admission baseline.
    await waitForEvent(staySocket, SOCKET_EVENTS.ROOM_PLAYER_JOINED, 5000);
    const joinsBefore = joinsAfterReconnect.length;
    reconnected.emit(SOCKET_EVENTS.AUTH_JOIN, { roomId: room.id });
    const resync = await waitForAny(reconnected, [SOCKET_EVENTS.ROOM_STATE, SOCKET_EVENTS.AUTH_ERROR], 5000);

    expect(resync.event).toBe(SOCKET_EVENTS.ROOM_STATE);
    expect(resync.data.furniture).toHaveLength(3);
    expect(resync.data.players).toHaveLength(2);
    expect(joinsAfterReconnect.length).toBe(joinsBefore);
  });

  it('reloads furniture for a solo room on a clean reconnect', async () => {
    const owner = await makeUser('resync_solo_owner');
    const visitor = await makeUser('resync_solo_visitor');
    const { room } = await seedRoom(owner.id, { maxOccupants: 20, furnitureCount: 3 });

    const socket = await createAuthenticatedSocket(serverUrl, visitor.id, sockets, {
      username: visitor.username,
    });
    socket.emit(SOCKET_EVENTS.AUTH_JOIN, { roomId: room.id });
    const first = await waitForEvent(socket, SOCKET_EVENTS.ROOM_STATE, 5000);
    expect(first.furniture).toHaveLength(3);

    socket.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 300));

    const reconnected = await createAuthenticatedSocket(serverUrl, visitor.id, sockets, {
      username: visitor.username,
    });
    reconnected.emit(SOCKET_EVENTS.AUTH_JOIN, { roomId: room.id });
    const second = await waitForEvent(reconnected, SOCKET_EVENTS.ROOM_STATE, 5000);
    expect(second.furniture).toHaveLength(3);
    expect(second.players).toHaveLength(1);
    expect(second.players[0].id).toBe(visitor.id);
  });
});