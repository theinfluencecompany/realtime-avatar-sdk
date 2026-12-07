import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test, type TestContext } from "node:test";
import { runInThisContext } from "node:vm";
import { StrictMode, createElement, useEffect, useState, type ComponentType, type ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { build } from "esbuild";
import type { RealtimeAvatarLiveKitRoomProps } from "../src/react/index.ts";

// The web room bridge from source, over the INSTALLED @livekit/components-react LiveKitRoom and
// livekit-client: the commit ordering these tests pin is the installed useLiveKitRoom's. Only the
// Room's network methods are stubbed.
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true });
const require = createRequire(import.meta.url);
const livekit: typeof import("livekit-client") = require("livekit-client");
const { Room, RoomEvent, ConnectionState } = livekit;
type LiveKitRoomInstance = InstanceType<typeof Room>;
// Every Room the bridge builds for itself passes through here, so a test can control the rooms
// the SDK owns, not only a room it was handed.
let onRoomBuilt: ((room: LiveKitRoomInstance) => void) | undefined;
class TrackedRoom extends Room {
  constructor(...args: ConstructorParameters<typeof Room>) {
    super(...args);
    onRoomBuilt?.(this);
  }
}

const bundle = await build({
  entryPoints: [new URL("../src/react/livekit.ts", import.meta.url).pathname],
  bundle: true, write: false, platform: "node", format: "cjs", packages: "external",
});
const module: { exports: { RealtimeAvatarLiveKitRoom?: ComponentType<RealtimeAvatarLiveKitRoomProps> } } = { exports: {} };
// This realm, not a new context: arguments built inside the bridge must compare deep-equal here.
const load: unknown = runInThisContext(`(function (module, exports, require) {${bundle.outputFiles[0].text}\n})`);
assert.ok(typeof load === "function");
load(module, module.exports, (id: string): unknown => (id === "livekit-client" ? { ...livekit, Room: TrackedRoom } : require(id)));
const Bridge = module.exports.RealtimeAvatarLiveKitRoom;
assert.ok(Bridge);

const grant = (id = "web-test"): NonNullable<RealtimeAvatarLiveKitRoomProps["grant"]> => ({
  status: "ready", session_id: id, room_name: id, livekit_url: "wss://test.invalid",
  participant_token: `token-${id}`, participant_identity: "user", max_session_seconds: 600,
  idle_timeout_seconds: 120, join_timeout_seconds: 75, reservation_expires_at: "2026-10-10T00:00:00Z",
  stt_mode: "server", room_created: true, dispatch_created: true,
});

function controlledRoom(t: TestContext, room: LiveKitRoomInstance = new Room()) {
  const connect = t.mock.method(room, "connect", async () => {});
  const prepare = t.mock.method(room, "prepareConnection", async () => {});
  const disconnect = t.mock.method(room, "disconnect", async () => {});
  const microphone = t.mock.method(room.localParticipant, "setMicrophoneEnabled", async () => undefined);
  t.mock.method(room.localParticipant, "setCameraEnabled", async () => undefined);
  t.mock.method(room.localParticipant, "setScreenShareEnabled", async () => undefined);
  return { room, connect, prepare, disconnect, microphone };
}

async function mount(props: Partial<RealtimeAvatarLiveKitRoomProps> & { room: LiveKitRoomInstance; children?: ReactNode }) {
  const element = (next: typeof props) =>
    createElement(Bridge!, { grant: grant(), renderRoomAudio: false, playoutDelaySeconds: false, ...next });
  let renderer: ReactTestRenderer | undefined;
  await act(async () => { renderer = create(element(props)); });
  const mounted = renderer!;
  return {
    update: async (next: typeof props) => act(async () => { mounted.update(element(next)); }),
    unmount: async () => act(async () => { mounted.unmount(); }),
  };
}

test("web room starts connecting on the grant's commit, before the in-room tree's first effect", async (t) => {
  const f = controlledRoom(t);
  let connectsAtFirstEffect: number | undefined;
  function InRoom() {
    useEffect(() => { connectsAtFirstEffect ??= f.connect.mock.callCount(); }, []);
    return null;
  }
  const mounted = await mount({ room: f.room, connectOptions: { autoSubscribe: true }, children: createElement(InRoom) });
  assert.equal(connectsAtFirstEffect, 1, "the room was still unconnected when the in-room tree ran its effects");
  assert.deepEqual(f.connect.mock.calls[0].arguments, ["wss://test.invalid", "token-web-test", { autoSubscribe: true }]);
  // A connect on the room is the whole intent; preparing is for a held connect only.
  assert.equal(f.prepare.mock.callCount(), 0);
  await mounted.unmount();
  assert.ok(f.disconnect.mock.callCount() >= 1, "the grant's room outlived its segment");
});

test("web room publishes the microphone once when the signal connects before LiveKitRoom listens", async (t) => {
  const f = controlledRoom(t);
  let first = true;
  f.connect.mock.mockImplementation(async () => {
    // A signal connect fast enough to land inside the segment's own connect, before the room
    // component has adopted the room and registered its SignalConnected listener.
    if (first) f.room.emit(RoomEvent.SignalConnected);
    first = false;
  });
  const mounted = await mount({ room: f.room });
  assert.deepEqual(f.microphone.mock.calls.map((call) => call.arguments), [[true, undefined]]);
  await mounted.unmount();
});

test("web room with a held connect prepares the grant's region on the room that later connects", async (t) => {
  const f = controlledRoom(t);
  const mounted = await mount({ room: f.room, connect: false });
  assert.deepEqual(f.prepare.mock.calls.map((call) => call.arguments), [["wss://test.invalid", "token-web-test"]]);
  assert.equal(f.connect.mock.callCount(), 0);
  await mounted.update({ room: f.room, connect: true });
  assert.equal(f.connect.mock.calls[0]?.this, f.room);
  assert.equal(f.prepare.mock.callCount(), 1, "a connect must not be raced by a second prepare");
  await mounted.unmount();
});

test("web room builds one room per grant with the receiver defaults", async () => {
  const { useRoomContext }: typeof import("@livekit/components-react") = require("@livekit/components-react");
  const seen: LiveKitRoomInstance[] = [];
  function InRoom() {
    seen.push(useRoomContext());
    return null;
  }
  // No transport stub: in Node livekit-client refuses to connect (no WebRTC), which the segment
  // swallows and LiveKitRoom reports to its absent onError.
  const element = (id: string) => createElement(Bridge, {
    grant: grant(id), renderRoomAudio: false, playoutDelaySeconds: false, children: createElement(InRoom),
  });
  let renderer: ReactTestRenderer | undefined;
  await act(async () => { renderer = create(element("first")); });
  await act(async () => { renderer!.update(element("first")); });
  await act(async () => { renderer!.update(element("second")); });
  const rooms = [...new Set(seen)];
  assert.equal(rooms.length, 2, "a re-render or a new grant did not map to exactly one room each");
  for (const room of rooms) {
    assert.equal(room.options.adaptiveStream, false);
    assert.equal(room.options.dynacast, true);
  }
  await act(async () => { renderer!.unmount(); });
});

test("installed livekit-client: a connect on a connecting room joins the attempt in flight", async () => {
  // The segment's early connect relies on this: the room component's own connect, one commit
  // later, must share the attempt rather than abort and restart it. Pinned against the installed
  // client so a LiveKit bump that changes it fails here.
  const scope: { RTCPeerConnection?: unknown } = globalThis;
  const previous = Object.getOwnPropertyDescriptor(scope, "RTCPeerConnection");
  scope.RTCPeerConnection = class { addTransceiver() {} };
  try {
    const room = new Room();
    let attempts = 0;
    let finish: (() => void) | undefined;
    Reflect.set(room, "attemptConnection", () => {
      attempts += 1;
      return new Promise<void>((resolve) => { finish = resolve; });
    });
    const first = room.connect("wss://test.invalid", "token");
    const second = room.connect("wss://test.invalid", "token");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(attempts, 1, "the second connect started its own attempt");
    finish?.();
    await Promise.all([first, second]);
  } finally {
    if (previous) Object.defineProperty(scope, "RTCPeerConnection", previous);
    else delete scope.RTCPeerConnection;
  }
});

// A parent that takes the call away in the render its own first commit triggers: the segment
// mounts, starts connecting, and is gone before LiveKit's room component adopted the room.
function hiddenOnMount(bridge: Partial<RealtimeAvatarLiveKitRoomProps>) {
  return function Host() {
    const [show, setShow] = useState(true);
    useEffect(() => { setShow(false); }, []);
    return show ? createElement(Bridge!, { grant: grant(), renderRoomAudio: false, playoutDelaySeconds: false, ...bridge }) : null;
  };
}

test("web room disconnects the room it started connecting when it unmounts before LiveKitRoom adopted it", async (t) => {
  const f = controlledRoom(t);
  let renderer: ReactTestRenderer | undefined;
  await act(async () => { renderer = create(createElement(hiddenOnMount({ room: f.room }))); });
  await act(async () => {});
  assert.deepEqual(
    { connect: f.connect.mock.callCount(), disconnect: f.disconnect.mock.callCount() },
    { connect: 1, disconnect: 1 },
    "a segment that never reached LiveKitRoom left its room connecting",
  );
  await act(async () => { renderer!.unmount(); });
});

test("web room under StrictMode disconnects on the real unmount before adoption, not the simulated one", async (t) => {
  // StrictMode replays the mount effect (connect, cleanup, connect): the simulated unmount must
  // not tear the room down, the real one must.
  const strict = controlledRoom(t);
  let renderer: ReactTestRenderer | undefined;
  await act(async () => { renderer = create(createElement(StrictMode, null, createElement(hiddenOnMount({ room: strict.room })))); });
  await act(async () => {});
  assert.deepEqual(
    { connect: strict.connect.mock.callCount(), disconnect: strict.disconnect.mock.callCount() },
    { connect: 2, disconnect: 1 },
    "StrictMode: the room outlived its segment",
  );
  await act(async () => { renderer!.unmount(); });
});

test("web room under StrictMode keeps the room it connects while the segment stays mounted", async (t) => {
  const f = controlledRoom(t);
  let renderer: ReactTestRenderer | undefined;
  const element = () => createElement(StrictMode, null, createElement(Bridge!, {
    grant: grant(), room: f.room, renderRoomAudio: false, playoutDelaySeconds: false,
  }));
  await act(async () => { renderer = create(element()); });
  await act(async () => {});
  await act(async () => { renderer!.update(element()); });
  assert.equal(f.disconnect.mock.callCount(), 0, "StrictMode's simulated unmount disconnected a live segment's room");
  assert.ok(f.connect.mock.callCount() >= 1);
  await act(async () => { renderer!.unmount(); });
  assert.ok(f.disconnect.mock.callCount() >= 1, "the adopted room outlived its segment");
});

test("web room never disconnects a passed room it did not connect", async (t) => {
  // Already connected by the caller (a prejoined room): the bridge's connect is a no-op on it.
  const connected = controlledRoom(t);
  connected.room.state = ConnectionState.Connected;
  let renderer: ReactTestRenderer | undefined;
  await act(async () => { renderer = create(createElement(hiddenOnMount({ room: connected.room }))); });
  await act(async () => {});
  assert.equal(connected.disconnect.mock.callCount(), 0, "the caller's connected room was disconnected");
  await act(async () => { renderer!.unmount(); });

  // A held connect only prepares.
  const held = controlledRoom(t);
  await act(async () => { renderer = create(createElement(hiddenOnMount({ room: held.room, connect: false }))); });
  await act(async () => {});
  assert.equal(held.disconnect.mock.callCount(), 0, "a room the bridge only prepared was disconnected");
  await act(async () => { renderer!.unmount(); });
});

test("web room rotating its grant before LiveKitRoom adopted the first disconnects only the first room", async (t) => {
  const built: ReturnType<typeof controlledRoom>[] = [];
  onRoomBuilt = (room) => { built.push(controlledRoom(t, room)); };
  t.after(() => { onRoomBuilt = undefined; });
  function Host() {
    const [current, setCurrent] = useState(() => grant("first"));
    useEffect(() => { setCurrent(grant("second")); }, []);
    return createElement(Bridge!, { grant: current, renderRoomAudio: false, playoutDelaySeconds: false });
  }
  let renderer: ReactTestRenderer | undefined;
  await act(async () => { renderer = create(createElement(Host)); });
  await act(async () => {});
  assert.equal(built.length, 2, "one SDK-built room per grant");
  const [first, second] = built;
  assert.deepEqual(first.connect.mock.calls.map((call) => call.arguments[1]), ["token-first"]);
  assert.equal(first.disconnect.mock.callCount(), 1, "the rotated-away grant's room was left connecting");
  assert.equal(second.connect.mock.calls[0]?.arguments[1], "token-second");
  assert.equal(second.disconnect.mock.callCount(), 0, "the new grant's room was torn down");
  await act(async () => { renderer!.unmount(); });
  assert.ok(second.disconnect.mock.callCount() >= 1);
});

test("web room rotating a passed room to a new grant before adoption drops the old token's attempt", async (t) => {
  const f = controlledRoom(t);
  const order: string[] = [];
  f.connect.mock.mockImplementation(async (_url: string, token: string) => { order.push(`connect:${token}`); });
  f.disconnect.mock.mockImplementation(async () => { order.push("disconnect"); });
  function Host() {
    const [current, setCurrent] = useState(() => grant("first"));
    useEffect(() => { setCurrent(grant("second")); }, []);
    return createElement(Bridge!, { grant: current, room: f.room, renderRoomAudio: false, playoutDelaySeconds: false });
  }
  let renderer: ReactTestRenderer | undefined;
  await act(async () => { renderer = create(createElement(Host)); });
  await act(async () => {});
  assert.deepEqual(order.slice(0, 3), ["connect:token-first", "disconnect", "connect:token-second"]);
  assert.equal(order.filter((entry) => entry === "disconnect").length, 1, "the new grant's attempt was torn down");
  await act(async () => { renderer!.unmount(); });
});

test("web room keeps an adopted, connected room when the same session's grant gets a new token", async (t) => {
  const f = controlledRoom(t);
  const order: string[] = [];
  f.connect.mock.mockImplementation(async (_url: string, token: string) => {
    order.push(`connect:${token}`);
    f.room.state = ConnectionState.Connected;
  });
  f.disconnect.mock.mockImplementation(async () => {
    order.push("disconnect");
    f.room.state = ConnectionState.Disconnected;
  });
  const mounted = await mount({ room: f.room, grant: { ...grant("same-session"), participant_token: "t1" } });
  await act(async () => {});
  await mounted.update({ room: f.room, grant: { ...grant("same-session"), participant_token: "t2" } });
  await act(async () => {});
  assert.equal(order.includes("disconnect"), false, `an adopted room was torn down for a token refresh: ${JSON.stringify(order)}`);
  await mounted.unmount();
});
