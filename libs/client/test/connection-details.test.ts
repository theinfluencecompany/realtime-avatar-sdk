import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { ConnectionQuality, ConnectionState, RoomEvent, Track } from "livekit-client";
import type { AvatarCallProps, AvatarConnectionDetails, SessionLifecycleRoomBridgeProps } from "../src/react/index.ts";
import type { AvatarConnectionDetails as NativeDetails, SessionLifecycleRoomBridgeProps as NativeBridgeProps } from "../src/react-native/index.ts";
import { createExternalPerformanceObserver } from "../src/external-performance.ts";
import { lifecycleServerFrameSchema } from "../src/wire.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;
type SharedSnapshot = Assert<Equal<AvatarConnectionDetails, NativeDetails>>;
type SharedCallback = Assert<Equal<AvatarCallProps["onConnectionDetailsChange"], NativeBridgeProps["onConnectionDetailsChange"]>>;
type NativeState = Assert<Equal<AvatarConnectionDetails["connectionState"], ConnectionState>>;
type NativeQuality = Assert<Equal<AvatarConnectionDetails["localQuality"], ConnectionQuality>>;
type NativeStream = Assert<Equal<NonNullable<AvatarConnectionDetails["audio"]>["streamState"], Track.StreamState | null>>;
type SnapshotKeys = Assert<Equal<keyof AvatarConnectionDetails, "connectionState" | "localQuality" | "audio" | "video">>;
type Callback = NonNullable<SessionLifecycleRoomBridgeProps["onConnectionDetailsChange"]>;
const legacyBridge: SessionLifecycleRoomBridgeProps = {
  lifecycle: { onConnectionStateChange() {}, setAgentPresent() {}, registerLeaveRoom() {}, markActivity() {} },
};

// The actual shared bridge and AvatarCall execute with controlled React commits and
// native events. Existing lifecycle behavior is stubbed; no browser or network runs.
const bundle = await build({
  stdin: {
    contents: `import {SessionLifecycleRoomBridge} from './session-lifecycle';
      import {useAvatarCall} from './avatar-call';
      export {SessionLifecycleRoomBridge as bridge};
      export const render = () => SessionLifecycleRoomBridge({lifecycle: globalThis.fixture.lifecycle,
        onConnectionDetailsChange: globalThis.fixture.callback, onMediaModeChange: globalThis.fixture.mediaModeCallback});
      export const renderAvatar = () => useAvatarCall({client: {}, avatarId: 'avatar',
        onConnectionDetailsChange: globalThis.fixture.callback, correlatedAudio: globalThis.fixture.lifecycle.correlatedAudio});`,
    resolveDir: new URL("../src/react", import.meta.url).pathname,
  },
  bundle: true, write: false, platform: "node", format: "cjs", packages: "external",
  plugins: [{ name: "controlled-connection", setup(builder) {
    builder.onResolve({ filter: /^(react|\.\/livekit|\.\/avatar-video-surface|\.\/use-realtime-session|\.\/call-media|.*browser\/src\/correlated-audio\.ts)$/ }, ({ path }) => ({ path, namespace: "controlled" }));
    builder.onLoad({ filter: /.*/, namespace: "controlled" }, ({ path }) => ({ contents: path === "react"
      ? `export const useRef = (v) => globalThis.fixture.useRef(v);
         export const useEffect = (fn, deps) => globalThis.fixture.useEffect(fn, deps);
         export const useMemo = (fn) => fn(); export const useCallback = (fn) => fn;
         export const useState = () => {throw Error('unexpected lifecycle state')};
         export const createElement = (type, props, ...children) => {
           const node = {type, props, children}; globalThis.fixture.elements.push(node); return node;
         };
         export const Fragment = Symbol.for("react.fragment");`
      : path === "./livekit"
        ? `export const useRoomContext = () => globalThis.fixture.room;
           export const useConnectionState = () => globalThis.fixture.room.state;
           export const useVoiceAssistant = () => globalThis.fixture.assistant;
           export const useTranscriptions = () => []; export const useChat = () => ({send: () => {}});
           export const useLiveKitAvatarGrant = () => {}; export const RealtimeAvatarLiveKitRoom = () => null;
           export const publishesMicrophoneByDefault = () => false;`
        : path === "./avatar-video-surface"
          ? "export const AvatarVideoSurface = () => null;"
          : path === "./call-media"
            ? "export const useCallMedia = () => {};"
          : path.endsWith("/correlated-audio.ts")
            ? "export const attachCorrelatedAudio = (room, options) => { globalThis.audioBindings.push(options); return { startAudio: async () => {}, dispose: async () => { globalThis.audioDisposals.push(options); } }; };"
          : "export const useRealtimeSession = () => globalThis.fixture.session;" }));
  } }],
});

function room() {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  return {
    name: "first-room",
    state: ConnectionState.Connected,
    localParticipant: { connectionQuality: ConnectionQuality.Good },
    on(event: string, callback: (...args: unknown[]) => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)?.add(callback);
    },
    off(event: string, callback: (...args: unknown[]) => void) { listeners.get(event)?.delete(callback); },
    emit(event: string, ...args: unknown[]) { for (const callback of listeners.get(event) ?? []) callback(...args); },
    count() { return [...listeners.values()].reduce((count, set) => count + set.size, 0); },
  };
}

test("the real room bridge refuses spoofed performance and synchronously invalidates recovery", () => {
  const f = fixture();
  const frames: unknown[] = [];
  const invalidations: string[] = [];
  f.controlled.lifecycle.onLifecycleData = frame => { frames.push(frame); };
  f.controlled.lifecycle.invalidateExternalPerformance = reason => { invalidations.push(reason); };
  f.render();
  const payload = new TextEncoder().encode(JSON.stringify({ kind: "external_performance" }));
  f.controlled.room.emit(RoomEvent.DataReceived, payload, {}, undefined, "rta.lifecycle");
  assert.equal(frames.length, 0);
  f.controlled.room.emit(RoomEvent.DataReceived, payload, f.controlled.assistant.agent, undefined, "rta.lifecycle");
  assert.equal(frames.length, 1);
  f.controlled.room.emit(RoomEvent.SignalReconnecting);
  assert.deepEqual(invalidations, ["connection_lost"]);
  f.controlled.room.state = ConnectionState.Reconnecting;
  f.controlled.room.emit(RoomEvent.DataReceived, payload, f.controlled.assistant.agent, undefined, "rta.lifecycle");
  assert.equal(frames.length, 1);
  f.dispose();
});

test("ended frames authenticate the bound agent and held room before invalidating performance", () => {
  const f = fixture();
  const frames: unknown[] = [];
  f.controlled.lifecycle.onLifecycleData = frame => { frames.push(frame); };
  f.render();
  const payload = new TextEncoder().encode(JSON.stringify({ kind: "ended", reason: "session_cap" }));
  for (const sender of [undefined, {}, { ...f.controlled.assistant.agent }]) {
    f.controlled.room.emit(RoomEvent.DataReceived, payload, sender, undefined, "rta.lifecycle");
  }
  assert.equal(frames.length, 0);
  f.controlled.room.emit(RoomEvent.DataReceived, payload, f.controlled.assistant.agent, undefined, "rta.lifecycle");
  assert.equal(frames.length, 1);
  f.controlled.lifecycle.grant = { session_id: "second", room_name: "second-room" };
  f.render();
  f.controlled.room.emit(RoomEvent.DataReceived, payload, f.controlled.assistant.agent, undefined, "rta.lifecycle");
  assert.equal(frames.length, 1);
  f.dispose();
});

test("initial connection does not retire the external observer before its first frame", () => {
  const f = fixture();
  const invalidations: string[] = [];
  f.controlled.room.state = ConnectionState.Disconnected;
  f.controlled.lifecycle.onLifecycleData = () => {};
  f.controlled.lifecycle.invalidateExternalPerformance = reason => { invalidations.push(reason); };
  f.render();
  f.controlled.room.state = ConnectionState.Connecting;
  f.controlled.room.emit(RoomEvent.ConnectionStateChanged);
  f.controlled.room.state = ConnectionState.Connected;
  f.controlled.room.emit(RoomEvent.ConnectionStateChanged);
  assert.deepEqual(invalidations, []);
  f.controlled.room.state = ConnectionState.Reconnecting;
  f.controlled.room.emit(RoomEvent.ConnectionStateChanged);
  assert.deepEqual(invalidations, ["connection_lost"]);
  f.dispose();
});

test("losing the bound agent (a full LiveKit restart re-creates it) pauses observation, it does not end it", () => {
  const f = fixture();
  const invalidations: string[] = [];
  f.controlled.lifecycle.onLifecycleData = () => {};
  f.controlled.lifecycle.invalidateExternalPerformance = reason => { invalidations.push(reason); };
  f.render();
  f.controlled.assistant.agent = { ...f.controlled.assistant.agent };
  f.render();
  assert.deepEqual(invalidations, ["connection_lost"]);
  f.render();
  assert.deepEqual(invalidations, ["connection_lost"]);
  f.dispose();
});

// The real observer behind the real bridge: what the app's onFrame/onInvalidated actually see.
function observed(f: ReturnType<typeof fixture>) {
  const seen: string[] = [];
  const observer = createExternalPerformanceObserver("first", {
    onFrame: (frame) => { seen.push(`${frame.generation_id}:${frame.status}`); },
    onInvalidated: (reason) => { seen.push(reason); },
  });
  f.controlled.lifecycle.onLifecycleData = (frame) => {
    const parsed = lifecycleServerFrameSchema.safeParse(frame);
    if (parsed.success && parsed.data.kind === "external_performance") observer.receive(parsed.data);
  };
  f.controlled.lifecycle.invalidateExternalPerformance = (reason) => observer.invalidate(reason);
  f.controlled.lifecycle.resumeExternalPerformance = () => observer.resume();
  const send = (generation_id: string) => f.controlled.room.emit(RoomEvent.DataReceived, new TextEncoder().encode(JSON.stringify({
    kind: "external_performance", version: 1, session_id: "first", generation_id, status: "accepted",
    audible_checkpoint: "unavailable", audio_mapping: "unavailable",
  })), f.controlled.assistant.agent, undefined, "rta.lifecycle");
  return { seen, send };
}

test("an agent replaced within one render is observed again, not paused for the rest of the call", () => {
  const f = fixture();
  const { seen, send } = observed(f);
  f.render();
  send("g1");
  f.controlled.assistant.agent = { ...f.controlled.assistant.agent };
  f.render();
  send("g2");
  assert.deepEqual(seen, ["g1:accepted", "connection_lost", "g2:accepted"]);
  f.dispose();
});

test("a reconnect whose intermediate state never renders resumes on the room's own event", () => {
  const f = fixture();
  const { seen, send } = observed(f);
  f.render();
  f.controlled.room.state = ConnectionState.SignalReconnecting;
  f.controlled.room.emit(RoomEvent.SignalReconnecting);
  f.controlled.room.emit(RoomEvent.ConnectionStateChanged, ConnectionState.SignalReconnecting);
  f.controlled.room.state = ConnectionState.Connected;
  send("g1"); // still paused: nothing has said the call is back
  f.controlled.room.emit(RoomEvent.Reconnected);
  send("g2");
  assert.deepEqual(seen, ["connection_lost", "g2:accepted"]);
  f.dispose();
});

function source(quality: ConnectionQuality) {
  const publication: { track?: { streamState: Track.StreamState } } = { track: { streamState: Track.StreamState.Active } };
  return {
    participant: { connectionQuality: quality },
    publication,
  };
}

function fixture(windowValue?: object) {
  const callbacks: (() => void)[] = [];
  const uploads: Request[] = [];
  const audioBindings: unknown[] = [];
  const audioDisposals: unknown[] = [];
  const refs: { current: unknown }[] = [];
  const effects: { deps: unknown[]; cleanup?: void | (() => void) }[] = [];
  let refIndex = 0, effectIndex = 0;
  const received: (AvatarConnectionDetails | null)[] = [];
  const record: Callback = (details) => { received.push(details); };
  const controlled: {
    room: ReturnType<typeof room>;
    assistant: { agent: ReturnType<typeof source>["participant"] & { identity?: string; attributes?: Record<string, string> }; state: string; audioTrack?: ReturnType<typeof source>; videoTrack?: ReturnType<typeof source> };
    lifecycle: Omit<typeof legacyBridge.lifecycle, "grant"> & {
      grant?: Pick<NonNullable<SessionLifecycleRoomBridgeProps["lifecycle"]["grant"]>, "session_id" | "connection_history"> & { room_name?: string } | null;
    };
    callback?: Callback;
    mediaModeCallback?: SessionLifecycleRoomBridgeProps["onMediaModeChange"];
    elements: { type: unknown; props?: Record<string, unknown> }[];
    session: object;
    useRef: (value: unknown) => { current: unknown };
    useEffect: (setup: () => void | (() => void), deps: unknown[]) => void;
  } = {
    room: room(),
    assistant: { agent: { identity: "bound-agent", connectionQuality: ConnectionQuality.Lost }, state: "listening",
      audioTrack: source(ConnectionQuality.Excellent), videoTrack: source(ConnectionQuality.Poor) },
    lifecycle: { ...legacyBridge.lifecycle, grant: { session_id: "first", room_name: "first-room" } },
    callback: record, elements: [],
    session: { phase: { kind: "live" }, clocks: { sessionRemainingMs: null }, microphone: { status: "off" }, audioPlayback: "unknown" },
    useRef(value) {
      const index = refIndex++;
      return refs[index] ?? (refs[index] = { current: value });
    },
    useEffect(setup, deps) {
      const index = effectIndex++;
      const previous = effects[index];
      if (previous && deps.every((value, position) => Object.is(value, previous.deps[position]))) return;
      previous?.cleanup?.();
      effects[index] = { deps, cleanup: setup() };
    },
  };
  const module: { exports: { render?: () => void; renderAvatar?: () => void; bridge?: unknown } } = { exports: {} };
  runInNewContext(bundle.outputFiles[0].text, {
    fixture: controlled, audioBindings, audioDisposals, module, exports: module.exports, require: createRequire(import.meta.url),
    window: windowValue, AbortSignal, TextDecoder,
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      uploads.push(new Request(input, init));
      return new Response(null, { status: 204 });
    },
    queueMicrotask: (callback: () => void) => { callbacks.push(callback); },
    setInterval() { throw new Error("connection details must not poll"); },
  });
  return {
    controlled, received, record, uploads, audioBindings, audioDisposals,
    render(callback = controlled.callback) { controlled.callback = callback; refIndex = effectIndex = 0; module.exports.render?.(); },
    renderAvatar() { module.exports.renderAvatar?.(); return controlled.elements.filter((node) => node.type === module.exports.bridge); },
    pending() { return callbacks.length; },
    flushOne() { callbacks.shift()?.(); },
    flush() { while (callbacks.length) callbacks.shift()?.(); },
    dispose() { for (const effect of effects) effect.cleanup?.(); },
  };
}

test("AvatarCall disables ordinary room audio only for the correlated observer", () => {
  const f = fixture();
  f.renderAvatar();
  assert.ok(f.controlled.elements.some(node => node.props?.renderRoomAudio === true));
  f.controlled.elements.length = 0;
  f.controlled.lifecycle.correlatedAudio = { onPosition() {}, onInvalidated() {} };
  f.renderAvatar();
  assert.ok(f.controlled.elements.some(node => node.props?.renderRoomAudio === false));
  assert.ok(!f.controlled.elements.some(node => node.props?.renderRoomAudio === true));
  f.dispose();
});

test("correlated bridge is opt-in, bound to agent and grant, and never duplicates on observer rerender", () => {
  const f = fixture();
  f.render(); assert.equal(f.audioBindings.length, 0);
  f.controlled.lifecycle.correlatedAudio = { onPosition() {}, onInvalidated() {} };
  f.render(); assert.equal(f.audioBindings.length, 1);
  f.controlled.lifecycle.onLifecycleData = () => {};
  f.render();
  f.controlled.room.emit(RoomEvent.DataReceived, new TextEncoder().encode(JSON.stringify({ kind: "ended" })), f.controlled.assistant.agent, undefined, "rta.lifecycle");
  assert.equal(f.audioDisposals.length, 0, "malformed ended must not dispose audio");
  f.controlled.lifecycle.correlatedAudio = { onPosition() {}, onInvalidated() {} };
  f.render(); assert.equal(f.audioBindings.length, 1);
  f.controlled.lifecycle.grant = { session_id: "second", room_name: "second-room" };
  f.render(); assert.equal(f.audioBindings.length, 1); assert.equal(f.audioDisposals.length, 1);
  f.controlled.room.name = "second-room";
  f.render(); assert.equal(f.audioBindings.length, 2);
  assert.ok(typeof f.audioBindings[1] === "object" && f.audioBindings[1] !== null && "sessionId" in f.audioBindings[1] && f.audioBindings[1].sessionId === "second");
  f.dispose(); assert.equal(f.audioDisposals.length, 2);
});

const historyGrant: NonNullable<NonNullable<SessionLifecycleRoomBridgeProps["lifecycle"]["grant"]>["connection_history"]> = {
  endpoint: "https://rta.example.invalid/v1/connection-history",
  token: "x".repeat(32),
  expiresAt: "2099-01-01T00:00:00.000Z",
};

test("a legacy bridge without grant metadata still reports its room and agent", () => {
  const f = fixture({});
  const states: ConnectionState[] = [];
  const agents: boolean[] = [];
  f.controlled.lifecycle = { ...legacyBridge.lifecycle,
    onConnectionStateChange: (state) => { states.push(state); },
    setAgentPresent: (present) => { agents.push(present); } };
  f.render();
  assert.deepEqual(states, [ConnectionState.Connected]);
  assert.deepEqual(agents, [true]);
  f.dispose();
});

test("an explicitly bound bridge waits until a caller-supplied room belongs to its grant", () => {
  const f = fixture({});
  const states: ConnectionState[] = [];
  const agents: boolean[] = [];
  f.controlled.lifecycle = { ...legacyBridge.lifecycle, grant: { session_id: "replacement", room_name: "new-room" },
    onConnectionStateChange: (state) => { states.push(state); },
    setAgentPresent: (present) => { agents.push(present); } };
  f.render();
  assert.deepEqual(states, []);
  assert.deepEqual(agents, []);
  f.controlled.room.name = "new-room";
  f.render();
  assert.deepEqual(states, [ConnectionState.Connected]);
  assert.deepEqual(agents, [true]);
  f.dispose();
});

test("actual mode reads late-join state and trusts only the bound agent", () => {
  const f = fixture({});
  const modes: unknown[] = [];
  const replacement: NonNullable<SessionLifecycleRoomBridgeProps["onMediaModeChange"]> = (mode) => { modes.push(mode); };
  f.controlled.mediaModeCallback = (mode) => { modes.push(mode); };
  const agent = f.controlled.assistant.agent;
  agent.attributes = { "rta.media_mode": "voice" };
  f.render();
  assert.deepEqual(modes, ["voice"]);
  f.controlled.room.emit(RoomEvent.ParticipantAttributesChanged, {}, { attributes: { "rta.media_mode": "video" } });
  assert.deepEqual(modes, ["voice"]);
  agent.attributes["rta.media_mode"] = "video";
  f.controlled.room.emit(RoomEvent.ParticipantAttributesChanged, {}, agent);
  f.controlled.room.emit(RoomEvent.ParticipantAttributesChanged, {}, agent);
  assert.deepEqual(modes, ["voice", "avatar"]);
  f.controlled.mediaModeCallback = replacement;
  f.render();
  assert.deepEqual(modes, ["voice", "avatar"]);
  f.dispose();
  assert.deepEqual(modes, ["voice", "avatar", null]);
  f.controlled.room.emit(RoomEvent.ParticipantAttributesChanged, {}, agent);
  assert.equal(modes.length, 3);
  assert.equal(f.controlled.room.count(), 0);
});

test("missing tracks do not imply voice and replaced sessions retire their mode", () => {
  const f = fixture({});
  const modes: unknown[] = [];
  f.controlled.mediaModeCallback = (mode) => { modes.push(mode); };
  f.controlled.assistant.videoTrack = undefined;
  f.render();
  assert.deepEqual(modes, [null]);
  const agent = f.controlled.assistant.agent;
  agent.attributes = { "rta.media_mode": "voice" };
  f.controlled.room.emit(RoomEvent.ParticipantAttributesChanged, {}, agent);
  assert.deepEqual(modes, [null, "voice"]);
  f.controlled.lifecycle.grant = null;
  f.render();
  assert.deepEqual(modes, [null, "voice", null]);
  f.dispose();
});

test("established actual mode never flickers to null on transient agent churn within one session", () => {
  const f = fixture({});
  const modes: unknown[] = [];
  f.controlled.mediaModeCallback = (mode) => { modes.push(mode); };
  const agent = f.controlled.assistant.agent;
  agent.attributes = { "rta.media_mode": "voice" };
  f.render();
  assert.deepEqual(modes, ["voice"]);

  // Agent transiently disappears (e.g., reconnect / participant churn): must NOT flicker null.
  f.controlled.assistant.agent = undefined as unknown as typeof agent;
  f.render();
  assert.deepEqual(modes, ["voice"]);

  // Agent returns as a fresh object before attributes sync: still must NOT flicker null.
  const replacementAgent: typeof agent = { identity: "bound-agent", connectionQuality: ConnectionQuality.Good };
  f.controlled.assistant.agent = replacementAgent;
  f.render();
  assert.deepEqual(modes, ["voice"]);

  // Same mode re-announced on replacement agent: deduplicated, no bounce.
  replacementAgent.attributes = { "rta.media_mode": "voice" };
  f.controlled.room.emit(RoomEvent.ParticipantAttributesChanged, {}, replacementAgent);
  assert.deepEqual(modes, ["voice"]);

  // Explicit mode change on replacement agent still delivers.
  replacementAgent.attributes = { "rta.media_mode": "video" };
  f.controlled.room.emit(RoomEvent.ParticipantAttributesChanged, {}, replacementAgent);
  assert.deepEqual(modes, ["voice", "avatar"]);

  // Rotating to a new session retires the previous binding cleanly with null.
  f.controlled.lifecycle.grant = { session_id: "second", room_name: "first-room" };
  f.controlled.assistant.agent = { identity: "bound-agent", connectionQuality: ConnectionQuality.Good };
  f.render();
  assert.deepEqual(modes, ["voice", "avatar", null]);
  f.dispose();
});

test("connection history mounts and uploads with a native window lacking DOM event methods", () => {
  const f = fixture({});
  f.controlled.lifecycle.grant = { session_id: "first", connection_history: historyGrant };
  assert.doesNotThrow(() => f.render());
  f.flush();
  assert.equal(f.received.length, 1);
  assert.equal(f.uploads.length, 1);
  assert.equal(f.uploads[0].url, historyGrant.endpoint);
  assert.doesNotThrow(() => f.dispose());
  assert.equal(f.controlled.room.count(), 0);
});

test("connection history does not bind an event source without listener cleanup", () => {
  let subscriptions = 0;
  const f = fixture({ addEventListener() { subscriptions++; } });
  f.controlled.lifecycle.grant = { session_id: "first", connection_history: historyGrant };
  f.render();
  assert.equal(subscriptions, 0);
  f.flush();
  assert.equal(f.uploads.length, 1);
  assert.doesNotThrow(() => f.dispose());
});

test("browser pagehide still flushes history and removes the same listener on unmount", (t) => {
  const browser = new EventTarget();
  const add = t.mock.method(browser, "addEventListener");
  const remove = t.mock.method(browser, "removeEventListener");
  const f = fixture(browser);
  f.controlled.lifecycle.grant = { session_id: "first", connection_history: historyGrant };
  f.render();
  assert.equal(add.mock.callCount(), 1);
  f.flushOne();
  assert.equal(f.uploads.length, 0);
  browser.dispatchEvent(new Event("pagehide"));
  assert.equal(f.uploads.length, 1);
  f.dispose();
  assert.equal(remove.mock.callCount(), 1);
  assert.deepEqual(remove.mock.calls[0].arguments, add.mock.calls[0].arguments);
});

test("details are opt-in, initial delivery is deferred, and publishers are selected independently", () => {
  const off = fixture(); off.controlled.callback = undefined;
  assert.ok(off.controlled.assistant.audioTrack);
  Object.defineProperty(off.controlled.assistant.audioTrack.publication, "track", {
    get() { throw new Error("opt-out must not read details"); },
  });
  off.render(); assert.equal(off.pending(), 0); off.flush();
  assert.equal(off.controlled.room.count(), 0); assert.deepEqual(off.received, []);
  const f = fixture(); f.render();
  assert.equal(f.received.length, 0);
  f.flush();
  assert.deepEqual(structuredClone(f.received), [{ connectionState: "connected", localQuality: "good",
    audio: { publisherQuality: "excellent", streamState: "active" }, video: { publisherQuality: "poor", streamState: "active" } }]);
  f.dispose(); assert.equal(f.received.at(-1), null); assert.equal(f.controlled.room.count(), 0);
});

test("native changes deduplicate unchanged facts and ignore unrelated participants", () => {
  const f = fixture(); f.render(); f.flush();
  const r = f.controlled.room;
  r.emit(RoomEvent.ConnectionQualityChanged, ConnectionQuality.Poor, { connectionQuality: ConnectionQuality.Poor });
  r.emit(RoomEvent.TrackStreamStateChanged, {}, Track.StreamState.Paused);
  r.emit(RoomEvent.TrackSubscribed, {}, {});
  r.emit(RoomEvent.TrackUnsubscribed, {}, {});
  assert.equal(f.pending(), 0);
  r.emit(RoomEvent.ConnectionStateChanged, r.state); f.flush();
  assert.equal(f.received.length, 1);
  r.localParticipant.connectionQuality = ConnectionQuality.Poor;
  r.emit(RoomEvent.ConnectionQualityChanged, ConnectionQuality.Poor, r.localParticipant); f.flush();
  assert.equal(f.received.at(-1)?.localQuality, ConnectionQuality.Poor);
  assert.equal(f.received.length, 2);
  r.state = ConnectionState.Reconnecting;
  r.emit(RoomEvent.ConnectionStateChanged, r.state); f.flush();
  assert.equal(f.received.at(-1)?.connectionState, ConnectionState.Reconnecting);
  const video = f.controlled.assistant.videoTrack; assert.ok(video?.publication.track);
  video.publication.track.streamState = Track.StreamState.Paused;
  r.emit(RoomEvent.TrackStreamStateChanged, video.publication, Track.StreamState.Paused, video.participant); f.flush();
  assert.equal(f.received.at(-1)?.video?.streamState, Track.StreamState.Paused);
  assert.equal(f.received.at(-1)?.audio?.streamState, Track.StreamState.Active);
  f.dispose();
});

test("absent publishers differ from Unknown and unsubscription clears only stream state", () => {
  const f = fixture(); f.controlled.assistant.audioTrack = undefined; f.controlled.assistant.videoTrack = undefined;
  f.render(); f.flush(); assert.equal(f.received.at(-1)?.audio, null); assert.equal(f.received.at(-1)?.video, null);
  const video = source(ConnectionQuality.Unknown); f.controlled.assistant.videoTrack = video;
  f.render(); f.flush(); assert.equal(f.received.at(-1)?.video?.publisherQuality, ConnectionQuality.Unknown);
  video.publication.track = undefined;
  f.controlled.room.emit(RoomEvent.TrackUnsubscribed, {}, video.publication); f.flush();
  assert.equal(f.received.at(-1)?.video?.streamState, null);
  f.controlled.assistant.videoTrack = undefined; f.render(); f.flush();
  assert.equal(f.received.at(-1)?.video, null); f.dispose();
});

test("publisher replacement with equal facts rebinds future events without duplicate delivery", () => {
  const f = fixture(); f.render(); f.flush();
  const old = f.controlled.assistant.videoTrack;
  const next = source(ConnectionQuality.Poor); f.controlled.assistant.videoTrack = next;
  f.render(); f.flush(); assert.equal(f.received.length, 1);
  f.controlled.room.emit(RoomEvent.ConnectionQualityChanged, ConnectionQuality.Excellent, old?.participant); f.flush();
  assert.equal(f.received.length, 1);
  next.participant.connectionQuality = ConnectionQuality.Good;
  f.controlled.room.emit(RoomEvent.ConnectionQualityChanged, ConnectionQuality.Good, next.participant); f.flush();
  assert.equal(f.received.at(-1)?.video?.publisherQuality, ConnectionQuality.Good); f.dispose();
});

test("replacing the callback keeps the binding and sends pending facts only to the current handler", () => {
  const f = fixture(); f.render(); f.flush(); const count = f.controlled.room.count();
  const next: (AvatarConnectionDetails | null)[] = [];
  const handler: Callback = (details) => { next.push(details); };
  f.controlled.room.localParticipant.connectionQuality = ConnectionQuality.Lost;
  f.controlled.room.emit(RoomEvent.ConnectionQualityChanged, ConnectionQuality.Lost, f.controlled.room.localParticipant);
  f.render(handler); f.flush();
  assert.equal(f.controlled.room.count(), count); assert.equal(f.received.length, 1);
  assert.equal(next.length, 1); assert.equal(next[0]?.localQuality, ConnectionQuality.Lost);
  f.render((details) => { next.push(details); }); f.flush(); assert.equal(next.length, 1);
  f.dispose(); assert.equal(next.at(-1), null);
});

test("room replacement and same-room remints reset the old handler before the new snapshot", () => {
  for (const replaceRoom of [false, true]) {
    const f = fixture(); f.render(); f.flush(); const oldRoom = f.controlled.room;
    oldRoom.localParticipant.connectionQuality = ConnectionQuality.Lost;
    oldRoom.emit(RoomEvent.ConnectionQualityChanged, ConnectionQuality.Lost, oldRoom.localParticipant);
    if (replaceRoom) f.controlled.room = room();
    f.controlled.lifecycle.grant = { session_id: "second" };
    const next: (AvatarConnectionDetails | null)[] = [];
    f.render((details) => { next.push(details); });
    assert.equal(f.received.at(-1), null); assert.equal(next.length, 0);
    f.flush(); assert.equal(f.received.length, 2); assert.equal(next.length, 1);
    if (replaceRoom) assert.equal(oldRoom.count(), 0);
    f.dispose(); assert.equal(next.at(-1), null);
  }
});

test("retiring an opt-in clears the old view and cancels pending delivery", () => {
  const f = fixture(); f.render();
  f.controlled.callback = undefined; f.render(); f.flush();
  assert.deepEqual(f.received, [null]); assert.equal(f.controlled.room.count(), 0);
  f.render(f.record); f.flush(); assert.equal(f.received.length, 2);
  f.dispose(); f.flush(); assert.equal(f.received.at(-1), null); assert.equal(f.received.length, 3);
});

test("a cleared grant stays reset until a new grant arrives on the same room", () => {
  const f = fixture(); f.controlled.lifecycle.grant = null;
  f.render(); f.flush();
  assert.equal(f.controlled.room.count(), 0); assert.deepEqual(f.received, []);
  f.controlled.lifecycle.grant = { session_id: "first" };
  f.render(); f.flush(); assert.equal(f.received.length, 1);
  f.controlled.room.localParticipant.connectionQuality = ConnectionQuality.Lost;
  f.controlled.room.emit(RoomEvent.ConnectionQualityChanged, ConnectionQuality.Lost, f.controlled.room.localParticipant);
  f.controlled.lifecycle.grant = null;
  f.render(); f.flush();
  assert.equal(f.received.at(-1), null); assert.equal(f.received.length, 2);
  assert.equal(f.controlled.room.count(), 0);
  f.controlled.lifecycle.grant = { session_id: "second" };
  f.render(); f.flush(); assert.equal(f.received.length, 3);
  f.dispose();
});

test("legacy bridges without a grant still report their bound room", () => {
  const f = fixture(); delete f.controlled.lifecycle.grant;
  f.render(); f.flush(); assert.equal(f.received.length, 1);
  f.dispose(); assert.equal(f.received.at(-1), null);
});

test("throwing and rejected handlers cannot interrupt native events or cleanup", async () => {
  for (const asyncFailure of [false, true]) {
    const f = fixture();
    f.render(() => { if (asyncFailure) return Promise.reject(new Error("sink failed")); throw new Error("sink failed"); });
    assert.doesNotThrow(() => f.flush()); assert.doesNotThrow(() => f.dispose());
    await new Promise((resolve) => setImmediate(resolve)); assert.equal(f.controlled.room.count(), 0);
  }
});

test("AvatarCall forwards the optional callback to its one existing shared bridge", () => {
  const f = fixture(); const bridges = f.renderAvatar();
  assert.equal(bridges.length, 1);
  assert.equal(bridges[0]?.props?.onConnectionDetailsChange, f.record);
});
