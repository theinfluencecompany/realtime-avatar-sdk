import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test, type TestContext } from "node:test";
import { runInThisContext } from "node:vm";
import { createElement, type ComponentType } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { build } from "esbuild";
import { ConnectionState, Room, RoomEvent } from "livekit-client";
import type { RealtimeAvatarLiveKitRoomProps } from "../src/react/index.ts";
import { createPrejoinRoom } from "../src/react/prejoin.ts";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true });
const require = createRequire(import.meta.url);
const livekit: typeof import("livekit-client") = require("livekit-client");

const bundle = await build({
  entryPoints: [new URL("../src/react/livekit.ts", import.meta.url).pathname],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  packages: "external",
});
const mod: { exports: { RealtimeAvatarLiveKitRoom?: ComponentType<RealtimeAvatarLiveKitRoomProps> } } = {
  exports: {},
};
const load: unknown = runInThisContext(`(function (module, exports, require) {${bundle.outputFiles[0].text}\n})`);
assert.ok(typeof load === "function");
load(mod, mod.exports, (id: string): unknown => (id === "livekit-client" ? livekit : require(id)));
const Bridge = mod.exports.RealtimeAvatarLiveKitRoom!;

const grant = (roomName = "prejoined-room"): NonNullable<RealtimeAvatarLiveKitRoomProps["grant"]> => ({
  status: "ready",
  session_id: "sess-prejoin",
  room_name: roomName,
  livekit_url: "wss://test.invalid",
  participant_token: "token-live",
  participant_identity: "user-1",
  max_session_seconds: 600,
  idle_timeout_seconds: 120,
  join_timeout_seconds: 75,
  reservation_expires_at: "2026-10-10T00:00:00Z",
  stt_mode: "server",
  room_created: true,
  dispatch_created: true,
});

function controlledPrejoinRoom(t: TestContext, roomName: string) {
  const room = new Room({ adaptiveStream: false, dynacast: true });
  Object.defineProperty(room, "name", { value: roomName, configurable: true });
  const connect = t.mock.method(room, "connect", async () => {
    room.state = ConnectionState.Connected;
  });
  const disconnect = t.mock.method(room, "disconnect", async () => {
    room.state = ConnectionState.Disconnected;
  });
  const microphone = t.mock.method(room.localParticipant, "setMicrophoneEnabled", async () => undefined);
  t.mock.method(room.localParticipant, "setCameraEnabled", async () => undefined);
  t.mock.method(room.localParticipant, "setScreenShareEnabled", async () => undefined);
  // Simulate a subscribe-only prejoin token (`canPublish: false`).
  Reflect.set(room.localParticipant, "permissions", { canSubscribe: true, canPublish: false });
  return { room, connect, disconnect, microphone };
}

test("createPrejoinRoom claims a subscribe-only connected room immediately without waiting on canPublish", async (t) => {
  const f = controlledPrejoinRoom(t, "prejoined-room");
  let beforeConnectCalls = 0;
  const prejoin = createPrejoinRoom({
    beforeConnect: () => {
      beforeConnectCalls += 1;
    },
    createRoom: () => f.room,
  });

  await prejoin.join({
    livekit_url: "wss://test.invalid",
    participant_token: "token-sub-only",
  });
  assert.equal(beforeConnectCalls, 1);
  assert.deepEqual(f.connect.mock.calls[0].arguments, [
    "wss://test.invalid",
    "token-sub-only",
    { autoSubscribe: true },
  ]);

  // Immediate synchronous claim even while `canPublish === false`!
  const claimed = prejoin.claim("prejoined-room");
  assert.equal(claimed, f.room);
  assert.equal(prejoin.current(), null);
  assert.equal(f.disconnect.mock.callCount(), 0);
});

test("createPrejoinRoom disconnects and returns null when grant room name does not match", async (t) => {
  const f = controlledPrejoinRoom(t, "prejoined-room");
  const prejoin = createPrejoinRoom({ createRoom: () => f.room });
  await prejoin.join({ livekit_url: "wss://test.invalid", participant_token: "token-sub-only" });

  assert.equal(prejoin.claim("different-room"), null);
  assert.equal(f.disconnect.mock.callCount(), 1);
});

test("RealtimeAvatarLiveKitRoom mounts a subscribe-only prejoined room immediately and publishes mic once canPublish arrives", async (t) => {
  const { useRoomContext }: typeof import("@livekit/components-react") = require("@livekit/components-react");
  const f = controlledPrejoinRoom(t, "prejoined-room");
  f.room.state = ConnectionState.Connected;

  let mountedRoom: Room | undefined;
  function RemoteViewer() {
    mountedRoom = useRoomContext();
    return null;
  }

  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(
      createElement(Bridge, {
        grant: grant("prejoined-room"),
        room: f.room,
        renderRoomAudio: false,
        playoutDelaySeconds: false,
        children: createElement(RemoteViewer),
      }),
    );
  });

  // 1) Room context is mounted immediately at t=0 so remote media renders right away!
  assert.equal(mountedRoom, f.room);
  // 2) Local microphone was NOT published while `canPublish === false`.
  assert.equal(f.microphone.mock.callCount(), 0);

  // 3) Server upgrades permissions to `canPublish: true` -> microphone publishes once cleanly!
  await act(async () => {
    Reflect.set(f.room.localParticipant, "permissions", { canSubscribe: true, canPublish: true });
    f.room.emit(
      RoomEvent.ParticipantPermissionsChanged,
      { canSubscribe: true, canPublish: false } as never,
      f.room.localParticipant,
    );
  });
  assert.deepEqual(
    f.microphone.mock.calls.map((call) => call.arguments),
    [[true, undefined]],
  );

  // 4) Subsequent permission updates do not double-publish.
  await act(async () => {
    f.room.emit(
      RoomEvent.ParticipantPermissionsChanged,
      { canSubscribe: true, canPublish: true } as never,
      f.room.localParticipant,
    );
  });
  assert.equal(f.microphone.mock.callCount(), 1);

  await act(async () => {
    renderer!.unmount();
  });
});
