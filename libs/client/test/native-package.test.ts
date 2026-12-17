import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { test, type TestContext } from "node:test";
import { createElement, useEffect } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { Room, RoomEvent, ConnectionState, Track } from "livekit-client";
import { LKFeatureContext } from "@livekit/components-react";
import { useContext } from "react";
import { z } from "zod";

// Load the SHIPPED SDK entry and installed RN room/audio implementations. Only the
// native binary boundary is replaced; React, contexts and LiveKit hooks stay real.
const root = new URL("../../../", import.meta.url);
const native = new URL("node_modules/@livekit/react-native/lib/module/", root);
const audioEvents = channel("rta-sdk-native-package-test");
const calls: unknown[] = [];
audioEvents.subscribe((event) => calls.push(event));
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true });
const hooks = registerHooks({
  resolve(specifier, context, next) {
    // Typecheck against the owned source even in a clean checkout; execute its built public entry.
    if (specifier === "../src/react-native/index.ts") return { url: new URL("libs/sdk-server/dist/react-native.js", root).href, shortCircuit: true };
    if (specifier === "@livekit/react-native") return { url: "fixture:livekit-native", shortCircuit: true };
    if (specifier === "react-native") return { url: "fixture:react-native", shortCircuit: true };
    if (specifier === "@livekit/react-native-webrtc") return { url: "fixture:react-native-webrtc", shortCircuit: true };
    if (specifier === "../LKNativeModule" && context.parentURL === new URL("audio/AudioSession.js", native).href) {
      return { url: new URL("LKNativeModule.js", native).href, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === "fixture:livekit-native") return {
      format: "module", shortCircuit: true,
      source: `export { LiveKitRoom } from ${JSON.stringify(new URL("components/LiveKitRoom.js", native).href)};
        export { default as AudioSession } from ${JSON.stringify(new URL("audio/AudioSession.js", native).href)};
        export function VideoTrack() { throw new Error('RTCView requires a native device'); }
        export function registerGlobals() { throw new Error('WebRTC globals require a native device'); }`,
    };
    if (url === "fixture:react-native-webrtc") return {
      format: "module", shortCircuit: true,
      source: `import { channel } from 'node:diagnostics_channel';
        export const AudioEngineMuteMode = { Unknown: -1, VoiceProcessing: 0, RestartEngine: 1, InputMixer: 2 };
        export const AudioDeviceModule = {
          isRecording: () => true,
          getMuteMode: () => AudioEngineMuteMode.VoiceProcessing,
          setMicrophoneMuted: async (muted) => channel('rta-sdk-native-package-test').publish(\`mute:\${muted}\`),
        };
        export class MediaStream {
          constructor(tracks = []) { this._tracks = tracks; }
          toURL() { return 'stream://test'; }
          release() {}
        }
        export function RTCView() { return null; }`,
    };
    if (url === "fixture:react-native") return {
      format: "module", shortCircuit: true,
      source: `import { channel } from 'node:diagnostics_channel';
        export const Platform = (globalThis.rtaTestPlatform ??= { OS: 'ios', select: (options) => options.ios ?? options.default });
        export const AppState = { currentState: 'active', addEventListener: () => ({ remove() {} }) };
        export const StyleSheet = { create: (styles) => styles, absoluteFillObject: {} };
        export const Animated = {}, Image = 'Image', View = 'View', Text = 'Text';
        export const NativeModules = { LivekitReactNativeModule: {
          startAudioSession: async () => channel('rta-sdk-native-package-test').publish('start'),
          stopAudioSession: async () => channel('rta-sdk-native-package-test').publish('stop'),
        } };`,
    };
    return next(url, context);
  },
});
const sdk = await import("../src/react-native/index.ts");
hooks.deregister();
const isPlatform = (value: unknown): value is { OS: string } =>
  typeof value === "object" && value !== null && "OS" in value;
const platform: unknown = Reflect.get(globalThis, "rtaTestPlatform");
async function onAndroid(run: () => Promise<void>) {
  assert.ok(isPlatform(platform));
  platform.OS = "android";
  try { await run(); } finally { platform.OS = "ios"; }
}

type RoomProps = Parameters<typeof sdk.RealtimeAvatarLiveKitRoom>[0];
const grant = {
  session_id: "native-test", room_name: "native-room", livekit_url: "wss://test.invalid",
  participant_token: "test-token", stt_mode: "server", camera: true,
  status: "ready", participant_identity: "test-user", reservation_expires_at: "2026-10-01T00:00:00Z",
  room_created: true, dispatch_created: true, join_timeout_seconds: 30,
  idle_timeout_seconds: 60, max_session_seconds: 120,
} satisfies NonNullable<RoomProps["grant"]>;

async function mount(props: RoomProps) {
  let renderer: ReactTestRenderer | undefined;
  await act(async () => { renderer = create(createElement(sdk.RealtimeAvatarLiveKitRoom, props)); });
  assert.ok(renderer);
  const mounted = renderer;
  return {
    async update(next: RoomProps) {
      await act(async () => { mounted.update(createElement(sdk.RealtimeAvatarLiveKitRoom, next)); });
    },
    async unmount() { await act(async () => { mounted.unmount(); }); },
  };
}

function controlledRoom(t: TestContext) {
  const room = new Room({ adaptiveStream: false, dynacast: true });
  const connect = t.mock.method(room, "connect", async () => {});
  const prepare = t.mock.method(room, "prepareConnection", async () => {});
  const disconnect = t.mock.method(room, "disconnect", async () => {});
  const microphone = t.mock.method(room.localParticipant, "setMicrophoneEnabled", async () => undefined);
  const camera = t.mock.method(room.localParticipant, "setCameraEnabled", async () => undefined);
  t.mock.method(room.localParticipant, "setScreenShareEnabled", async () => undefined);
  return { room, connect, prepare, disconnect, microphone, camera };
}

test("native dependency contract pins one compatible context and transport group", async () => {
  const manifest = z.object({
    devDependencies: z.record(z.string(), z.string()),
    peerDependencies: z.record(z.string(), z.string()).optional(),
  });
  for (const workspace of ["client", "sdk-server"]) {
    const pkg = manifest.parse(JSON.parse(await readFile(new URL(`libs/${workspace}/package.json`, root), "utf8")));
    for (const [name, version] of Object.entries({
      "@livekit/react-native": "3.2.0", "@livekit/react-native-webrtc": "150.2.0",
      "livekit-client": "2.26.2", "@livekit/components-react": "2.9.26",
    })) assert.equal(pkg.devDependencies[name], version, `${workspace}: ${name}`);
    if (pkg.peerDependencies) {
      assert.equal(pkg.peerDependencies["@livekit/react-native"], "^3.0.0");
      assert.equal(pkg.peerDependencies["@livekit/react-native-webrtc"], "^144.2.0 || ^150.2.0");
      assert.equal(pkg.peerDependencies["livekit-client"], "^2.22.3");
    }
  }
});

test("packaged native room preserves grant, callbacks, shared room and feature contexts", async (t) => {
  const f = controlledRoom(t);
  const baseline = new Map([RoomEvent.SignalConnected, RoomEvent.Connected, RoomEvent.Disconnected, RoomEvent.MediaDevicesError]
    .map((event) => [event, f.room.listenerCount(event)]));
  const connected = t.mock.fn();
  const disconnected = t.mock.fn();
  const errors: Error[] = [];
  const featureFlags = { autoSubscription: true };
  let seenRoom: Room | undefined;
  let seenState: ConnectionState | undefined;
  let seenFlags: unknown;
  function Consumer() {
    seenRoom = sdk.useRoomContext();
    seenState = sdk.useConnectionState();
    seenFlags = useContext(LKFeatureContext);
    assert.equal(sdk.useLocalParticipant().localParticipant, f.room.localParticipant);
    return null;
  }
  calls.length = 0;
  const mounted = await mount({ grant, room: f.room, connectOptions: { autoSubscribe: false },
    onConnected: connected, onDisconnected: disconnected, onError: (error) => errors.push(error),
    featureFlags, children: createElement(Consumer) });
  assert.equal(seenRoom, f.room);
  assert.equal(seenState, ConnectionState.Disconnected);
  assert.equal(seenFlags, featureFlags);
  assert.deepEqual(f.connect.mock.calls[0].arguments, [grant.livekit_url, grant.participant_token, {
    autoSubscribe: false, rtcConfig: { enableSctpSnap: true },
  }]);
  assert.deepEqual(calls, ["start"]);
  await act(async () => { f.room.emit(RoomEvent.SignalConnected); f.room.emit(RoomEvent.Connected); });
  assert.deepEqual(f.microphone.mock.calls[0].arguments, [true, undefined]);
  assert.deepEqual(f.camera.mock.calls[0].arguments, [false, undefined]);
  assert.equal(connected.mock.callCount(), 1);
  await act(async () => { f.room.emit(RoomEvent.Disconnected); });
  assert.equal(disconnected.mock.callCount(), 1);
  assert.deepEqual(errors, []);
  await mounted.unmount();
  assert.deepEqual(calls, ["start", "stop"]);
  assert.equal(f.disconnect.mock.callCount(), 1);
  for (const [event, count] of baseline) {
    assert.equal(f.room.listenerCount(event), count, `leaked ${event} listener`);
  }
});

test("native room applies receiver defaults and allows explicit room-option overrides", async () => {
  let observed: Room | undefined;
  function Consumer() { observed = sdk.useRoomContext(); return null; }
  const defaults = await mount({ grant: null, children: createElement(Consumer) });
  assert.ok(observed);
  assert.equal(observed.options.adaptiveStream, false);
  assert.equal(observed.options.dynacast, true);
  await defaults.unmount();
  const overridden = await mount({ grant: null, options: { adaptiveStream: true, dynacast: false }, children: createElement(Consumer) });
  assert.equal(observed.options.adaptiveStream, true);
  assert.equal(observed.options.dynacast, false);
  await overridden.unmount();
});

test("native audio ownership follows connect intent, with opt-out and redial cleanup", async (t) => {
  const f = controlledRoom(t);
  calls.length = 0;
  const mounted = await mount({ grant: null, room: f.room });
  assert.deepEqual(calls, []);
  assert.equal(f.connect.mock.callCount(), 0);
  await mounted.update({ grant, room: f.room, connect: false });
  assert.deepEqual(calls, []);
  await mounted.update({ grant, room: f.room });
  await mounted.update({ grant, room: f.room, audio: false });
  assert.deepEqual(calls, ["start"], "rerenders must not restart the OS session");
  await mounted.update({ grant, room: f.room, connect: false });
  assert.deepEqual(calls, ["start", "stop"]);
  await mounted.update({ grant, room: f.room });
  await mounted.unmount();
  assert.deepEqual(calls, ["start", "stop", "start", "stop"]);
  calls.length = 0;
  const appOwned = await mount({ grant, room: f.room, manageAudioSession: false });
  await appOwned.unmount();
  assert.deepEqual(calls, []);
});

test("native camera requires server permission plus caller opt-in and passes capture options", async (t) => {
  const f = controlledRoom(t);
  const mounted = await mount({ grant: { ...grant, camera: false }, room: f.room, video: true });
  await act(async () => { f.room.emit(RoomEvent.SignalConnected); });
  assert.deepEqual(f.camera.mock.calls.at(-1)?.arguments, [false, undefined]);
  await mounted.update({ grant, room: f.room, video: true });
  await act(async () => { f.room.emit(RoomEvent.SignalConnected); });
  assert.deepEqual(f.camera.mock.calls.at(-1)?.arguments, [true, {
    resolution: { width: 640, height: 360, frameRate: 5 }, facingMode: "user",
  }]);
  const video = { facingMode: "environment" } satisfies RoomProps["video"];
  const audio = { echoCancellation: false };
  await mounted.update({ grant: { ...grant, stt_mode: "off" }, room: f.room, video, audio });
  await act(async () => { f.room.emit(RoomEvent.SignalConnected); });
  assert.deepEqual(f.camera.mock.calls.at(-1)?.arguments, [true, video]);
  assert.deepEqual(f.microphone.mock.calls.at(-1)?.arguments, [true, audio]);
  await mounted.update({ grant: { ...grant, stt_mode: "off" }, room: f.room });
  await act(async () => { f.room.emit(RoomEvent.SignalConnected); });
  assert.deepEqual(f.microphone.mock.calls.at(-1)?.arguments, [false, undefined]);
  await mounted.unmount();
});

test("native room forwards connection and media failures through LiveKit callbacks", async (t) => {
  const f = controlledRoom(t);
  const failure = new Error("connection refused");
  f.connect.mock.mockImplementation(async () => { throw failure; });
  const errors: Error[] = [];
  const mounted = await mount({ grant, room: f.room, onError: (error) => errors.push(error) });
  assert.deepEqual(errors, [failure]);
  const denied = new Error("permission denied");
  f.camera.mock.mockImplementation(async () => { throw denied; });
  await act(async () => { f.room.emit(RoomEvent.SignalConnected); });
  assert.deepEqual(errors, [failure, denied]);
  await mounted.unmount();
});

test("packaged native room clears the iOS app-wide input mute when its microphone goes live", async (t) => {
  const f = controlledRoom(t);
  const mounted = await mount({ grant, room: f.room });
  calls.length = 0;
  const local = f.room.localParticipant;
  const camera = { trackSid: "TR_camera", source: "camera", isMuted: false };
  const microphone = { trackSid: "TR_microphone", source: "microphone", isMuted: false };
  local.trackPublications.set(camera.trackSid, camera as never);
  await act(async () => { f.room.emit(RoomEvent.LocalTrackPublished, camera as never, local); });
  assert.deepEqual(calls, []);
  local.trackPublications.set(microphone.trackSid, microphone as never);
  await act(async () => { f.room.emit(RoomEvent.LocalTrackPublished, microphone as never, local); });
  assert.deepEqual(calls, ["mute:true", "mute:false"]);
  assert.equal("clearStaleInputMute" in sdk, false, "the raw clear is not public; the hook is");
  assert.equal(typeof sdk.useClearStaleInputMute, "function");
  await mounted.unmount();
  assert.equal(f.room.listenerCount(RoomEvent.LocalTrackPublished), 0, "leaked the clear's listener");
  assert.equal(f.room.listenerCount(RoomEvent.TrackUnmuted), 0, "leaked the clear's unmute listener");
});

test("native room starts connecting on the grant's commit, before the in-room tree's first effect", async (t) => {
  const f = controlledRoom(t);
  let connectsAtFirstEffect: number | undefined;
  function InRoom() {
    useEffect(() => { connectsAtFirstEffect ??= f.connect.mock.callCount(); }, []);
    return null;
  }
  const mounted = await mount({ grant, room: f.room, children: createElement(InRoom) });
  assert.equal(connectsAtFirstEffect, 1, "the room was still unconnected when the in-room tree ran its effects");
  assert.equal(f.prepare.mock.callCount(), 0);
  await mounted.unmount();
  assert.equal(f.disconnect.mock.callCount(), 1);
});

test("native room publishes the microphone once when the signal connects before LiveKitRoom listens", async (t) => {
  const f = controlledRoom(t);
  let first = true;
  f.connect.mock.mockImplementation(async () => {
    if (first) f.room.emit(RoomEvent.SignalConnected);
    first = false;
  });
  const mounted = await mount({ grant, room: f.room });
  assert.deepEqual(f.microphone.mock.calls.map((call) => call.arguments), [[true, undefined]]);
  await mounted.unmount();
});

test("native room keeps SCTP snap on through the join's setConfiguration, unless the caller set it", async (t) => {
  const f = controlledRoom(t);
  const mounted = await mount({ grant, room: f.room });
  assert.ok(f.connect.mock.callCount() >= 1);
  for (const call of f.connect.mock.calls) {
    assert.deepEqual(call.arguments[2], { rtcConfig: { enableSctpSnap: true } });
  }
  await mounted.unmount();
  const g = controlledRoom(t);
  const rtcConfig = { enableSctpSnap: false, iceTransportPolicy: "relay" } satisfies RTCConfiguration & { enableSctpSnap: boolean };
  const explicit = await mount({ grant, room: g.room, connectOptions: { autoSubscribe: true, rtcConfig } });
  assert.deepEqual(g.connect.mock.calls[0].arguments[2], { autoSubscribe: true, rtcConfig });
  await explicit.unmount();
});

test("native room with a held connect prepares the grant's region on the room that later connects", async (t) => {
  const f = controlledRoom(t);
  const mounted = await mount({ grant, room: f.room, connect: false });
  assert.deepEqual(f.prepare.mock.calls.map((call) => call.arguments), [[grant.livekit_url, grant.participant_token]]);
  assert.equal(f.connect.mock.callCount(), 0);
  await mounted.update({ grant, room: f.room });
  assert.equal(f.connect.mock.calls[0]?.this, f.room);
  assert.equal(f.prepare.mock.callCount(), 1);
  await mounted.unmount();
});

function videoTrack(frames: { decoded: number }) {
  return {
    kind: "video",
    getRTCStatsReport: async () => new Map([["inbound", {
      type: "inbound-rtp", framesDecoded: frames.decoded, framesReceived: frames.decoded,
    }]]),
  };
}
const microphoneWrites = (f: ReturnType<typeof controlledRoom>) => f.microphone.mock.calls.map((call) => call.arguments[0]);

test("android holds the microphone until her first video frame, then publishes it once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await onAndroid(async () => {
    const f = controlledRoom(t);
    const mounted = await mount({ grant, room: f.room, audio: { echoCancellation: true } });
    await act(async () => { f.room.emit(RoomEvent.SignalConnected); });
    assert.deepEqual(microphoneWrites(f), [false], "the microphone was published at join");
    const frames = { decoded: 0 };
    await act(async () => { f.room.emit(RoomEvent.TrackSubscribed, videoTrack(frames) as never, {} as never, {} as never); });
    assert.deepEqual(microphoneWrites(f), [false], "subscription alone is not her first frame");
    frames.decoded = 1;
    await act(async () => { t.mock.timers.tick(500); });
    await act(async () => {});
    assert.deepEqual(f.microphone.mock.calls.map((call) => call.arguments), [[false, undefined], [true, { echoCancellation: true }]]);
    await act(async () => { t.mock.timers.tick(20_000); });
    assert.equal(f.microphone.mock.callCount(), 2, "the hold released twice");
    await mounted.unmount();
  });
});

test("android releases the microphone hold for a voice agent and after the bounded wait", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await onAndroid(async () => {
    const voice = controlledRoom(t);
    const first = await mount({ grant, room: voice.room });
    await act(async () => { voice.room.emit(RoomEvent.SignalConnected); });
    const agent = { attributes: { "rta.media_mode": "voice" } };
    await act(async () => { voice.room.emit(RoomEvent.ParticipantAttributesChanged, {}, agent as never); });
    assert.deepEqual(microphoneWrites(voice), [false, true]);
    await first.unmount();

    const slow = controlledRoom(t);
    const second = await mount({ grant, room: slow.room });
    await act(async () => { slow.room.emit(RoomEvent.SignalConnected); });
    await act(async () => { t.mock.timers.tick(11_999); });
    assert.deepEqual(microphoneWrites(slow), [false]);
    await act(async () => { t.mock.timers.tick(1); });
    assert.deepEqual(microphoneWrites(slow), [false, true]);
    await second.unmount();

    // Released before the signal connected: the room publishes at join, exactly once.
    const late = controlledRoom(t);
    const third = await mount({ grant, room: late.room });
    await act(async () => { t.mock.timers.tick(12_000); });
    await act(async () => { late.room.emit(RoomEvent.SignalConnected); });
    assert.deepEqual(microphoneWrites(late), [true]);
    await third.unmount();
  });
});

test("android publishes at join when the hold is turned off, and iOS never holds", async (t) => {
  await onAndroid(async () => {
    const f = controlledRoom(t);
    const mounted = await mount({ grant, room: f.room, microphoneAfterVideo: false });
    await act(async () => { f.room.emit(RoomEvent.SignalConnected); });
    assert.deepEqual(microphoneWrites(f), [true]);
    await mounted.unmount();
  });
  const ios = controlledRoom(t);
  const mounted = await mount({ grant, room: ios.room });
  await act(async () => { ios.room.emit(RoomEvent.SignalConnected); });
  assert.deepEqual(microphoneWrites(ios), [true]);
  await mounted.unmount();
});

test("android never publishes a held microphone into a room that already disconnected", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await onAndroid(async () => {
    const f = controlledRoom(t);
    const mounted = await mount({ grant, room: f.room });
    await act(async () => { f.room.emit(RoomEvent.SignalConnected); });
    await act(async () => { f.room.emit(RoomEvent.Disconnected); });
    await act(async () => { t.mock.timers.tick(12_000); });
    assert.deepEqual(microphoneWrites(f), [false]);
    await mounted.unmount();
  });
});

test("android reads her video's stats only after the subscription has had time to answer, every 500 ms", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await onAndroid(async () => {
    const f = controlledRoom(t);
    const mounted = await mount({ grant, room: f.room });
    await act(async () => { f.room.emit(RoomEvent.SignalConnected); });
    let reads = 0;
    const track = {
      kind: "video",
      getRTCStatsReport: async () => {
        reads += 1;
        return new Map([["inbound", { type: "inbound-rtp", framesDecoded: 0, framesReceived: 0 }]]);
      },
    };
    await act(async () => { f.room.emit(RoomEvent.TrackSubscribed, track as never, {} as never, {} as never); });
    assert.equal(reads, 0, "a stats read queued on the WebRTC thread beside the subscription's own answer");
    await act(async () => { t.mock.timers.tick(499); });
    assert.equal(reads, 0);
    await act(async () => { t.mock.timers.tick(1); });
    await act(async () => {});
    assert.equal(reads, 1);
    await act(async () => { t.mock.timers.tick(500); });
    await act(async () => {});
    assert.equal(reads, 2);
    await mounted.unmount();
  });
});

test("android leaves a microphone the app published and muted during the hold as the app left it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await onAndroid(async () => {
    const f = controlledRoom(t);
    const mounted = await mount({ grant, room: f.room, audio: true });
    await act(async () => { f.room.emit(RoomEvent.SignalConnected); });
    // The app unmutes during the hold (LiveKit publishes the track), then mutes again.
    const local = f.room.localParticipant;
    await act(async () => {
      await local.setMicrophoneEnabled(true);
      f.room.emit(RoomEvent.LocalTrackPublished, { source: Track.Source.Microphone, isMuted: false } as never, local);
      await local.setMicrophoneEnabled(false);
    });
    await act(async () => { t.mock.timers.tick(12_000); });
    await act(async () => {});
    assert.deepEqual(microphoneWrites(f), [false, true, false], "releasing the hold re-enabled a microphone the app had muted");
    await mounted.unmount();
  });
});

test("android does not hold the microphone of a call the SDK minted as voice", async (t) => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 204 });
  t.after(() => { globalThis.fetch = previousFetch; });
  await onAndroid(async () => {
    const f = controlledRoom(t);
    type GrantClient = Parameters<typeof sdk.useLiveKitAvatarGrant>[0]["client"];
    const client = {
      createLiveKitSessionOrBusy: async () => ({ status: "ready" as const, grant: { ...grant, session_id: "voice-call" } }),
      releaseLiveKitSession: async () => true,
      releaseLiveKitSessionBeacon: () => false,
      releaseLiveKitQueueTicket: async () => true,
      releaseLiveKitQueueTicketBeacon: () => false,
    } as unknown as GrantClient;
    const session = { avatarId: "ava_test", mode: "voice" as const };
    function VoiceCall() {
      const state = sdk.useLiveKitAvatarGrant({ client, session });
      return createElement(sdk.RealtimeAvatarLiveKitRoom, { grant: state.grant, room: f.room });
    }
    let renderer: ReactTestRenderer | undefined;
    await act(async () => { renderer = create(createElement(VoiceCall)); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    assert.equal(f.connect.mock.callCount() >= 1, true, "the minted grant never reached the room");
    await act(async () => { f.room.emit(RoomEvent.SignalConnected); });
    assert.deepEqual(microphoneWrites(f), [true], "a voice call waited for a video frame that never comes");
    await act(async () => { renderer!.unmount(); });
  });
});

test("android leaves the app's microphone publication alone at release, even one published before the hold listened", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await onAndroid(async () => {
    const f = controlledRoom(t);
    const mounted = await mount({ grant, room: f.room, audio: true });
    await act(async () => { f.room.emit(RoomEvent.SignalConnected); });
    // The app's own microphone, muted, whose LocalTrackPublished the hold never saw (published on
    // the room before the call mounted it).
    const appMicrophone = { source: Track.Source.Microphone, isMuted: true };
    t.mock.method(f.room.localParticipant, "getTrackPublication", (source: Track.Source) =>
      source === Track.Source.Microphone ? appMicrophone : undefined);
    await act(async () => { t.mock.timers.tick(12_000); });
    await act(async () => {});
    assert.deepEqual(microphoneWrites(f), [false], "releasing the hold unmuted the app's microphone publication");
    await mounted.unmount();
  });
});

test("packaged native room attaches a subscribe-only prejoined room immediately and publishes mic once canPublish arrives", async (t) => {
  const f = controlledRoom(t);
  Object.defineProperty(f.room, "name", { value: grant.room_name, configurable: true });
  f.room.state = ConnectionState.Connected;
  Reflect.set(f.room.localParticipant, "permissions", { canSubscribe: true, canPublish: false });

  let mountedRoom: Room | undefined;
  function Viewer() {
    mountedRoom = sdk.useRoomContext();
    return null;
  }
  const mounted = await mount({ grant, room: f.room, children: createElement(Viewer) });
  assert.equal(mountedRoom, f.room);
  assert.equal(f.microphone.mock.callCount(), 0, "must not publish microphone while canPublish is false");

  await act(async () => {
    Reflect.set(f.room.localParticipant, "permissions", { canSubscribe: true, canPublish: true });
    f.room.emit(
      RoomEvent.ParticipantPermissionsChanged,
      { canSubscribe: true, canPublish: false } as never,
      f.room.localParticipant,
    );
  });
  assert.deepEqual(microphoneWrites(f), [true]);
  await mounted.unmount();
});

test("packaged native entry exposes first-class video binding, globals, and prejoin helpers", () => {
  for (const name of [
    "registerGlobals",
    "ensureOfferWithJoinSupport",
    "createPrejoinRoom",
    "useNativeAvatarVideoBinding",
    "useNativeReceiverVideoTrack",
    "collectRoomVideoReceivers",
    "parseInboundVideoStats",
    "readReceiverStatsOnce",
    "selectBestVideoReceiver",
    "shouldPollFallbackReceivers",
    "resolveNativeFrameStability",
  ] as const) {
    assert.equal(typeof sdk[name], "function", `missing export ${name} on realtime-avatar/react-native`);
  }
});
