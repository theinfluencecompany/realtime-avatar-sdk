import { ConnectionState, Room, RoomEvent, type RoomConnectOptions, type RoomOptions } from "livekit-client";

export type PrejoinRoomGrant = Readonly<{ livekit_url: string; participant_token: string; room_name?: string }>;
export type CreatePrejoinRoomOptions = {
  roomOptions?: RoomOptions;
  connectOptions?: RoomConnectOptions;
  beforeConnect?: () => void;
  createRoom?: (options: RoomOptions) => Room;
};
export type PrejoinRoomHandle = Readonly<{
  join: (grant: PrejoinRoomGrant, onClosed?: () => void) => Promise<Room>;
  claim: (grantRoomName: string) => Room | null;
  current: () => Room | null;
  leave: () => void;
}>;

/** Subscribe-only prejoin handle that claims immediately without waiting on `canPublish`. */
export function createPrejoinRoom(options: CreatePrejoinRoomOptions = {}): PrejoinRoomHandle {
  const roomOptions: RoomOptions = { adaptiveStream: false, dynacast: true, ...options.roomOptions };
  const connectOptions: RoomConnectOptions = { autoSubscribe: true, ...options.connectOptions };
  const buildRoom = options.createRoom ?? ((opts: RoomOptions) => new Room(opts));
  let held: { room: Room; onDisconnected: () => void } | null = null;
  let generation = 0;

  const detach = (disconnect: boolean): Room | null => {
    const entry = held;
    held = null;
    if (!entry) return null;
    entry.room.off(RoomEvent.Disconnected, entry.onDisconnected);
    if (disconnect) void Promise.resolve(entry.room.disconnect()).catch(() => {});
    return entry.room;
  };

  return {
    async join(grant, onClosed) {
      const myGen = ++generation;
      detach(true);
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
    claim(grantRoomName) {
      generation++;
      if (!held) return null;
      const matches = held.room.name === grantRoomName && held.room.state === ConnectionState.Connected;
      return matches ? detach(false) : (detach(true), null);
    },
    current: () => held?.room ?? null,
    leave() {
      generation++;
      detach(true);
    },
  };
}
