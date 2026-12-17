import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { Room, RoomEvent } from "livekit-client";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true });

// Controlled React Native + WebRTC + LiveKit-components test harness for native video binding.
type AppStateListener = (state: string) => void;
const appStateListeners = new Set<AppStateListener>();
let currentAppState = "active";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "react-native") return { url: "fixture:rn-video-binding", shortCircuit: true };
    if (specifier === "@livekit/react-native-webrtc") {
      return { url: "fixture:webrtc-video-binding", shortCircuit: true };
    }
    if (specifier === "@livekit/components-react") {
      return { url: "fixture:lk-components-video-binding", shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === "fixture:rn-video-binding") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export const Platform = (globalThis.__rtaVideoPlatform ??= { OS: 'ios' });
          export const AppState = {
            get currentState() { return globalThis.__rtaGetAppState(); },
            addEventListener(type, listener) {
              if (type === 'change') globalThis.__rtaAppStateListeners.add(listener);
              return { remove() { globalThis.__rtaAppStateListeners.delete(listener); } };
            },
          };`,
      };
    }
    if (url === "fixture:webrtc-video-binding") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export class MediaStream {
          constructor(tracks = []) {
            this.tracks = tracks;
            this.released = false;
            this.releasedTracks = null;
            (globalThis.__rtaCreatedStreams ??= []).push(this);
          }
          toURL() { return 'stream://' + (this.tracks[0]?.id ?? 'empty'); }
          release(releaseTracks = true) {
            this.released = true;
            this.releasedTracks = releaseTracks;
          }
        }`,
      };
    }
    if (url === "fixture:lk-components-video-binding") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export const useRoomContext = () => globalThis.__rtaVideoFixture.room;
          export const useConnectionState = () => globalThis.__rtaVideoFixture.connectionState;
          export const useVoiceAssistant = () => globalThis.__rtaVideoFixture.assistant;
          export const useTracks = () => globalThis.__rtaVideoFixture.tracks;
          export const isTrackReference = (ref) => Boolean(ref && ref.publication && ref.publication.track);`,
      };
    }
    return next(url, context);
  },
});

Reflect.set(globalThis, "__rtaGetAppState", () => currentAppState);
Reflect.set(globalThis, "__rtaAppStateListeners", appStateListeners);

const bindingMod = await import("../src/react-native/video-binding.ts");
hooks.deregister();

function setAppState(next: string): void {
  currentAppState = next;
  for (const listener of appStateListeners) listener(next);
}

function makeNativeTrack(id: string, overrides: Partial<{ readyState: string; enabled: boolean; muted: boolean }> = {}) {
  return {
    id,
    kind: "video",
    readyState: overrides.readyState ?? "live",
    enabled: overrides.enabled ?? true,
    muted: overrides.muted ?? false,
  };
}

test("parseInboundVideoStats and selectBestVideoReceiver pick the decoding m-line out of 3 preallocated video receivers", () => {
  const reportIdle = new Map([
    ["audio", { type: "inbound-rtp", kind: "audio", bytesReceived: 50_000 }],
    ["v0", { type: "inbound-rtp", kind: "video", bytesReceived: 0, framesDecoded: 0, framesReceived: 0 }],
  ]);
  const reportBytesOnly = new Map([
    ["v1", { type: "inbound-rtp", kind: "video", bytesReceived: 12_000, framesDecoded: 0, framesReceived: 0 }],
  ]);
  const reportDecoding = new Map([
    ["v2", { type: "inbound-rtp", kind: "video", bytesReceived: 48_000, framesDecoded: 14, framesReceived: 15, frameWidth: 576, frameHeight: 1024 }],
  ]);

  const e0 = bindingMod.parseInboundVideoStats(reportIdle);
  const e1 = bindingMod.parseInboundVideoStats(reportBytesOnly);
  const e2 = bindingMod.parseInboundVideoStats(reportDecoding);
  assert.deepEqual(e2, {
    bytesReceived: 48_000,
    framesDecoded: 14,
    framesReceived: 15,
    frameWidth: 576,
    frameHeight: 1024,
  });

  const t0 = makeNativeTrack("slot-0");
  const t1 = makeNativeTrack("slot-1");
  const t2 = makeNativeTrack("slot-2");
  const picked = bindingMod.selectBestVideoReceiver([
    { track: t0 as never, inbound: e0!, measured: true },
    { track: t1 as never, inbound: e1!, measured: true },
    { track: t2 as never, inbound: e2!, measured: true },
  ]);
  assert.equal(picked?.track, t2);

  // Without decoded frames yet, bytesReceived beats idle slot 0.
  const pickedBytes = bindingMod.selectBestVideoReceiver([
    { track: t0 as never, inbound: e0!, measured: true },
    { track: t1 as never, inbound: e1!, measured: true },
  ]);
  assert.equal(pickedBytes?.track, t1);
});

test("shouldPollFallbackReceivers stops polling when backgrounded or when publication track is bound", () => {
  assert.equal(
    bindingMod.shouldPollFallbackReceivers({
      appActive: false,
      hasBoundPublicationTrack: false,
      hasObservers: false,
    }),
    false,
  );
  assert.equal(
    bindingMod.shouldPollFallbackReceivers({
      appActive: false,
      hasBoundPublicationTrack: false,
      hasObservers: true,
    }),
    false,
  );
  assert.equal(
    bindingMod.shouldPollFallbackReceivers({
      appActive: true,
      hasBoundPublicationTrack: true,
      hasObservers: false,
    }),
    false,
  );
  assert.equal(
    bindingMod.shouldPollFallbackReceivers({
      appActive: true,
      hasBoundPublicationTrack: false,
      hasObservers: false,
    }),
    true,
  );
});

test("resolveNativeFrameStability preserves shown state across stream/metadata handoffs on the same track", () => {
  const room = {};
  const trackA = {};
  const trackB = {};
  const shown = { room, track: trackA };

  assert.deepEqual(
    bindingMod.resolveNativeFrameStability(shown, { room, track: trackA, connected: true }),
    { keepShown: true, nextShown: shown },
  );
  assert.deepEqual(
    bindingMod.resolveNativeFrameStability(shown, { room, track: trackB, connected: true }),
    { keepShown: false, nextShown: null },
  );
  assert.deepEqual(
    bindingMod.resolveNativeFrameStability(shown, { room, track: trackA, connected: false }),
    { keepShown: false, nextShown: null },
  );
});

test("readReceiverStatsOnce deduplicates concurrent reads and bounds hanging reads by timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  let resolveStats!: (report: unknown) => void;
  const receiver = {
    track: makeNativeTrack("t-dedup"),
    getStats: () => {
      calls += 1;
      return new Promise((resolve) => {
        resolveStats = resolve;
      });
    },
  } as unknown as RTCRtpReceiver;

  const first = bindingMod.readReceiverStatsOnce(receiver, 500);
  const second = bindingMod.readReceiverStatsOnce(receiver, 500);
  assert.equal(calls, 1, "concurrent reads must share one native getStats call");

  // Timing out returns null without launching a second native read while still in flight.
  t.mock.timers.tick(500);
  assert.equal(await first, null);
  assert.equal(await second, null);

  const third = bindingMod.readReceiverStatsOnce(receiver, 500);
  assert.equal(calls, 1, "in-flight read must still be deduplicated after a caller timed out");
  const report = new Map([["v", { type: "inbound-rtp", kind: "video", framesDecoded: 3 }]]);
  resolveStats(report);
  assert.equal(await third, report);
});

test("useNativeAvatarVideoBinding pauses stats polling in background, stops when publication binds, and preserves iOS producing across stream handoffs", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  setAppState("active");
  Reflect.set(globalThis, "__rtaCreatedStreams", []);

  const room = new Room();
  const trackSlot0 = makeNativeTrack("slot-0");
  const trackSlot1 = makeNativeTrack("slot-1");
  let statsReads = 0;
  const makeReceiver = (track: ReturnType<typeof makeNativeTrack>, framesDecoded: number) => ({
    track,
    getStats: async () => {
      statsReads += 1;
      return new Map([
        ["in", { type: "inbound-rtp", kind: "video", framesDecoded, bytesReceived: framesDecoded * 1000 }],
      ]);
    },
  });
  Reflect.set(room, "engine", {
    pcManager: {
      subscriber: {
        getTransceivers: () => [
          { receiver: makeReceiver(trackSlot0, 0) },
          { receiver: makeReceiver(trackSlot1, 9) },
        ],
      },
    },
    getTrackIdForReceiver: () => undefined,
  });

  const fixture = {
    room,
    connectionState: "connected",
    assistant: { videoTrack: undefined as unknown },
    tracks: [] as unknown[],
  };
  Reflect.set(globalThis, "__rtaVideoFixture", fixture);

  const firstFrames: unknown[] = [];
  let latest: ReturnType<typeof bindingMod.useNativeAvatarVideoBinding> | undefined;
  function Harness() {
    latest = bindingMod.useNativeAvatarVideoBinding({
      pollIntervalMs: 500,
      onFirstFrameRendered: (info) => firstFrames.push(info),
    });
    return null;
  }

  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(createElement(Harness));
  });
  await act(async () => {
    t.mock.timers.tick(0);
  });

  // Fallback picked slot-1 (9 decoded frames), NOT idle slot-0.
  assert.equal(latest?.binding?.origin, "receiver");
  assert.equal(latest?.binding?.track, trackSlot1);
  assert.equal(latest?.streamURL, "stream://slot-1");
  const readsWhileActive = statsReads;
  assert.ok(readsWhileActive >= 2);

  // Confirm decoded pixels on RTCView -> producing=true and onFirstFrameRendered fires once.
  await act(async () => {
    latest?.onDimensionsChange(576, 1024);
  });
  assert.equal(latest?.producing, true);
  assert.deepEqual(firstFrames, [{ observation: "dimensions", width: 576, height: 1024 }]);

  // Backgrounding the app MUST pause all receiver getStats() polling immediately!
  await act(async () => {
    setAppState("background");
  });
  const readsAtBackground = statsReads;
  await act(async () => {
    t.mock.timers.tick(5_000);
  });
  assert.equal(statsReads, readsAtBackground, "backgrounded app continued polling getStats()");

  // Returning to foreground resumes while still on fallback receiver.
  await act(async () => {
    setAppState("active");
  });
  await act(async () => {
    t.mock.timers.tick(500);
  });
  assert.ok(statsReads > readsAtBackground, "returning to foreground did not resume fallback poll");

  // Now the semantic publication attaches to the SAME native track (trackSlot1) with a new remote streamURL.
  fixture.assistant = {
    videoTrack: {
      participant: { identity: "agent-1", isLocal: false, kind: 4 },
      publication: {
        trackSid: "TR_video",
        kind: "video",
        isMuted: false,
        track: {
          mediaStreamTrack: trackSlot1,
          mediaStream: { toURL: () => "remote-stream://pub-1" },
        },
      },
    },
  };
  await act(async () => {
    renderer!.update(createElement(Harness));
  });

  // 1) Stream handed off cleanly to publication origin & remote stream URL.
  assert.equal(latest?.binding?.origin, "publication");
  assert.equal(latest?.streamURL, "remote-stream://pub-1");
  // 2) `producing` STAYED true across the stream handoff on the same native track (iOS shownRef guard)!
  assert.equal(latest?.producing, true, "stream handoff on the same native track reset producing to false");
  // 3) `onFirstFrameRendered` did NOT double-fire.
  assert.equal(firstFrames.length, 1);
  // 4) Fallback receiver polling STOPPED completely once the publication track bound!
  const readsAfterBind = statsReads;
  await act(async () => {
    t.mock.timers.tick(5_000);
  });
  assert.equal(statsReads, readsAfterBind, "fallback receiver polling kept running after publication bound");

  // Wrapper MediaStream was released with releaseTracks=false so LiveKit's remote track survived.
  const createdStreams = Reflect.get(globalThis, "__rtaCreatedStreams") as Array<{
    released: boolean;
    releasedTracks: boolean | null;
  }>;
  assert.ok(createdStreams.length >= 1);
  assert.equal(createdStreams[0].released, true);
  assert.equal(createdStreams[0].releasedTracks, false);

  await act(async () => {
    renderer!.unmount();
  });
  setAppState("active");
});
