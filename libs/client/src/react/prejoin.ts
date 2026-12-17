// ---------------------------------------------------------------------------
// Subscribe-only prejoin room helper — immediate attach without a `canPublish` stall.
//
// A prejoined LiveKit room connects with a subscribe-only token before the call
// starts so the WebSocket, ICE, and peer connection are already established when
// the user taps Call. When the call's grant arrives naming that same `room_name`,
// remote audio and video can already subscribe and render immediately — waiting
// for `localParticipant.permissions.canPublish` before handing the room to
// `RealtimeAvatarLiveKitRoom` stalled first-frame media (up to 4,000 ms) or even
// discarded a healthy room.
//
// `createPrejoinRoom` returns the connected room immediately on `claim(roomName)`,
// and `RealtimeAvatarLiveKitRoom` (via `usePublishPermissionReady`) holds ONLY
// local track publishing until `ParticipantPermissionsChanged` grants `canPublish`.
// ---------------------------------------------------------------------------
import {
  ConnectionState,
  Room,
  RoomEvent,
  type RoomConnectOptions,
  type RoomOptions,
} from "livekit-client";

/** Minimal subscribe-only grant returned by `/v1/realtime/livekit/prejoin`. */
export type PrejoinRoomGrant = Readonly<{
  livekit_url: string;
  participant_token: string;
  room_name?: string;
}>;

export type CreatePrejoinRoomOptions = {
  /** Room options passed when constructing the prejoined `Room`. */
  roomOptions?: RoomOptions;
  /** Connect options merged over `{ autoSubscribe: true }`. */
  connectOptions?: RoomConnectOptions;
  /** Optional hook invoked right before constructing/connecting a room (e.g. RN `registerGlobals`). */
  beforeConnect?: () => void;
  /** Optional custom `Room` factory (defaults to `new Room(roomOptions)`). */
  createRoom?: (options: RoomOptions) => Room;
};

export type PrejoinRoomHandle = Readonly<{
  /**
   * Connect a subscribe-only room for `grant`. Replaces any previous unclaimed room.
   * Rejects if the connection fails (leaving no leaked room behind).
   */
  join: (grant: PrejoinRoomGrant, onClosed?: () => void) => Promise<Room>;
  /**
   * Immediately claim the connected prejoined room when it matches `grantRoomName`.
   * Never waits on `localParticipant.permissions.canPublish`: remote media subscribes
   * and renders at t=0 while `RealtimeAvatarLiveKitRoom` defers only local publish
   * until `ParticipantPermissionsChanged` grants `canPublish`.
   *
   * Returns the `Room` on match (transferring ownership to the caller), or `null` if
   * no connected matching room is held (disconnecting any mismatched room).
   */
  claim: (grantRoomName: string) => Room | null;
  /** Current held room (unclaimed), or `null`. */
  current: () => Room | null;
  /** Disconnect and clear any held unclaimed room. Idempotent. */
  leave: () => void;
}>;

/**
 * Create a subscribe-only prejoin room handle with immediate attach semantics.
 * On React Native, import `createPrejoinRoom` from `"realtime-avatar/react-native"`
 * so WebRTC globals and native connect options (`enableSctpSnap`) are applied
 * automatically before `new Room()` runs.
 */
export function createPrejoinRoom(options: CreatePrejoinRoomOptions = {}): PrejoinRoomHandle {
  const roomOptions: RoomOptions = {
    adaptiveStream: false,
    dynacast: true,
    ...options.roomOptions,
  };
  const connectOptions: RoomConnectOptions = {
    autoSubscribe: true,
    ...options.connectOptions,
  };
  const buildRoom = options.createRoom ?? ((opts: RoomOptions) => new Room(opts));

  let held: { room: Room; onDisconnected: () => void } | null = null;
  let generation = 0;

  const detachHeld = (disconnect: boolean): Room | null => {
    const entry = held;
    held = null;
    if (!entry) return null;
    entry.room.off(RoomEvent.Disconnected, entry.onDisconnected);
    if (disconnect) void Promise.resolve(entry.room.disconnect()).catch(() => {});
    return entry.room;
  };

  return {
    async join(grant: PrejoinRoomGrant, onClosed?: () => void): Promise<Room> {
      const myGen = ++generation;
      detachHeld(true);
      options.beforeConnect?.();
      const room = buildRoom(roomOptions);
      const onDisconnected = (): void => {
        if (held?.room === room) held = null;
        onClosed?.();
      };
      room.once(RoomEvent.Disconnected, onDisconnected);
      try {
        await room.connect(grant.livekit_url, grant.participant_token, connectOptions);
      } catch (error) {
        room.off(RoomEvent.Disconnected, onDisconnected);
        void Promise.resolve(room.disconnect()).catch(() => {});
        throw error;
      }
      if (myGen !== generation || room.state !== ConnectionState.Connected) {
        room.off(RoomEvent.Disconnected, onDisconnected);
        void Promise.resolve(room.disconnect()).catch(() => {});
        return room;
      }
      held = { room, onDisconnected };
      return room;
    },

    claim(grantRoomName: string): Room | null {
      generation++;
      const entry = held;
      if (!entry) return null;
      const matches =
        entry.room.name === grantRoomName && entry.room.state === ConnectionState.Connected;
      if (!matches) {
        detachHeld(true);
        return null;
      }
      return detachHeld(false);
    },

    current(): Room | null {
      return held?.room ?? null;
    },

    leave(): void {
      generation++;
      detachHeld(true);
    },
  };
}
