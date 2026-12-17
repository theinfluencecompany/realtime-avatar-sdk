import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { ConnectionState } from "livekit-client";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { lifecycleServerFrameSchema } from "../src/wire.ts";
import type {
  AvatarCallHandle,
  AvatarCallProps,
  AvatarSessionClient,
  ExternalPerformanceFrame,
  ExternalPerformanceInvalidation,
  ExternalPerformanceObserver,
  RealtimeSessionApi,
  VoiceError,
  useRealtimeSession as UseRealtimeSession,
} from "../src/react/index.ts";
import type { VoiceError as NativeVoiceError, VoiceErrorCode as NativeVoiceErrorCode } from "../src/react-native/index.ts";

/**
 * A call minted with `voiceWebhook` speaks through the caller's endpoint. When that endpoint
 * fails, the worker says so on `rta.lifecycle` as a `voice_error` frame, and this is the only way
 * the app learns why she went quiet for a sentence (or, when `fatal`, why the call ended).
 *
 * The frame is decoded by the shared client, so the web and native entries get the same thing.
 */
const FRAME = {
  kind: "voice_error",
  code: "voice_webhook_timeout",
  message: "Your voice webhook sent no audio within 5000 ms.",
  fatal: false,
  request_id: "req_1",
};

test("the lifecycle decoder admits a voice_error frame", () => {
  const parsed = lifecycleServerFrameSchema.safeParse(FRAME);
  assert.ok(parsed.success, JSON.stringify(parsed.error?.issues));
  assert.equal(parsed.data.kind, "voice_error");
});

test("a code this SDK does not know yet still surfaces instead of being dropped", () => {
  const parsed = lifecycleServerFrameSchema.safeParse({ ...FRAME, code: "voice_webhook_rate_limited", status: 429 });
  assert.ok(parsed.success, "a newer worker's code made the whole frame disappear");
  assert.ok(parsed.data.kind === "voice_error" && parsed.data.code === "voice_webhook_rate_limited");
});

test("a frame missing what the contract requires is still refused", () => {
  const { fatal: _fatal, ...noFatal } = FRAME;
  assert.equal(lifecycleServerFrameSchema.safeParse(noFatal).success, false);
  assert.equal(lifecycleServerFrameSchema.safeParse({ ...FRAME, code: "" }).success, false);
});

test("the native entry names the same voice error types as the web one", () => {
  const known: NativeVoiceErrorCode = "voice_webhook_unauthorized";
  const future: NativeVoiceErrorCode = "voice_webhook_from_a_newer_worker";
  const same: NativeVoiceError = { code: known, message: "m", fatal: true } satisfies VoiceError;
  assert.equal(same.code, known);
  assert.equal(future.length > 0, true);
});

// ── the rendered hook, from the shipped `realtime-avatar/react` entry (built by `pretest`) ──
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true });
globalThis.fetch = async () => new Response(null, { status: 204 });
Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: {
    setTimeout, clearTimeout, setInterval, clearInterval,
    addEventListener: () => {}, removeEventListener: () => {},
  },
});

const sdk: { useRealtimeSession: typeof UseRealtimeSession } = await import(
  new URL("../../sdk-server/dist/react.js", import.meta.url).href
);

const client: AvatarSessionClient = {
  createLiveKitSessionOrBusy: async () => ({
    status: "ready",
    grant: {
      status: "ready", session_id: "sess_1", room_name: "room", livekit_url: "wss://test.invalid",
      participant_token: "token", participant_identity: "user", max_session_seconds: 600,
      idle_timeout_seconds: 120, join_timeout_seconds: 75, reservation_expires_at: "2026-10-05T00:00:00Z",
      stt_mode: "server", room_created: true, dispatch_created: true,
    },
  }),
  releaseLiveKitSession: async () => true,
  releaseLiveKitSessionBeacon: () => false,
  releaseLiveKitQueueTicket: async () => true,
  releaseLiveKitQueueTicketBeacon: () => false,
};

test("useRealtimeSession reports each voice error and keeps the last one", async () => {
  const seen: VoiceError[] = [];
  let session: RealtimeSessionApi | undefined;
  function Call(): null {
    session = sdk.useRealtimeSession({
      client,
      session: { avatarId: "ava_test", mode: "voice" },
      onVoiceError: (error) => seen.push(error),
    });
    return null;
  }
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => { renderer = create(createElement(Call)); });
  assert.equal(session?.voiceError, null);

  await act(async () => session?.onLifecycleData(FRAME));
  const first: VoiceError = { code: "voice_webhook_timeout", message: FRAME.message, fatal: false, requestId: "req_1" };
  assert.deepEqual(seen, [first]);
  assert.deepEqual(session?.voiceError, first);

  await act(async () => session?.onLifecycleData({
    kind: "voice_error", code: "voice_webhook_unauthorized", message: "Your voice webhook answered 401.", status: 401, fatal: true,
  }));
  const fatal: VoiceError = { code: "voice_webhook_unauthorized", message: "Your voice webhook answered 401.", status: 401, fatal: true };
  assert.deepEqual(seen, [first, fatal]);
  assert.deepEqual(session?.voiceError, fatal);

  await act(async () => session?.reset());
  assert.equal(session?.voiceError, null, "a reset call kept the previous call's voice error");
  await act(async () => renderer?.unmount());
});

// ── externalPerformance: an external-LLM call's admission/cancellation, through the shipped hook ──
const performance = (session_id: string, generation_id: string, status: ExternalPerformanceFrame["status"]) => ({
  kind: "external_performance", version: 1, session_id, generation_id, status,
  audible_checkpoint: "unavailable", audio_mapping: "unavailable",
}) as const satisfies ExternalPerformanceFrame;

test("the shipped hook observes one grant: a reconnect voids pending work and resumes only for new generations", async () => {
  const seen: string[] = [];
  const invalidations: ExternalPerformanceInvalidation[] = [];
  let session: RealtimeSessionApi | undefined;
  let mints = 0;
  const minting: AvatarSessionClient = {
    ...client,
    createLiveKitSessionOrBusy: async (request, options) => {
      const minted = await client.createLiveKitSessionOrBusy(request, options);
      return minted.status === "ready" ? { ...minted, grant: { ...minted.grant, session_id: `sess_${++mints}` } } : minted;
    },
  };
  function Call(): null {
    session = sdk.useRealtimeSession({
      client: minting, session: { avatarId: "ava_test", mode: "voice" },
      externalPerformance: {
        onFrame: (frame) => { seen.push(`${frame.session_id}/${frame.generation_id}:${frame.status}`); },
        onInvalidated: (reason) => { invalidations.push(reason); },
      },
    });
    return null;
  }
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => { renderer = create(createElement(Call)); });
  await act(async () => { session?.onConnected(); session?.setAgentPresent(true); });
  await act(async () => {
    session?.onLifecycleData(performance("sess_1", "g1", "accepted"));
    session?.onLifecycleData(performance("sess_1", "g1", "accepted"));
    session?.onLifecycleData({ ...performance("sess_1", "g0", "accepted"), epoch: 1 });
  });
  // A newer worker's added field is dropped, never a reason to lose the frame.
  assert.deepEqual(seen, ["sess_1/g1:accepted", "sess_1/g0:accepted"], "a duplicate reached the app");

  // LiveKit's in-place reconnect: the grant is kept, and everything already admitted is void.
  // Resuming is the room bridge's, from the room's own events (connection-details.test.ts); a
  // rendered state alone does not resume it.
  await act(async () => session?.onConnectionStateChange(ConnectionState.SignalReconnecting));
  await act(async () => session?.onLifecycleData(performance("sess_1", "g2", "accepted")));
  await act(async () => session?.onConnectionStateChange(ConnectionState.Connected));
  await act(async () => session?.resumeExternalPerformance?.());
  await act(async () => {
    session?.onLifecycleData(performance("sess_1", "g1", "audio_released"));
    session?.onLifecycleData(performance("sess_1", "g2", "audio_released"));
    session?.onLifecycleData(performance("sess_1", "g3", "accepted"));
  });
  assert.deepEqual(seen, ["sess_1/g1:accepted", "sess_1/g0:accepted", "sess_1/g3:accepted"]);
  assert.deepEqual(invalidations, ["connection_lost"]);

  // A redial is a new grant. The old grant's sink and invalidation reach nothing.
  const oldSink = session?.onLifecycleData;
  const oldInvalidate = session?.invalidateExternalPerformance;
  await act(async () => session?.reconnect());
  assert.equal(session?.grant?.session_id, "sess_2");
  assert.deepEqual(invalidations, ["connection_lost", "binding_changed"]);
  await act(async () => {
    oldInvalidate?.("ended");
    oldSink?.(performance("sess_1", "g4", "accepted"));
    session?.onLifecycleData(performance("sess_1", "g5", "accepted"));
    session?.onLifecycleData(performance("sess_2", "g6", "accepted"));
  });
  assert.deepEqual(seen.slice(3), ["sess_2/g6:accepted"]);

  // The worker's own `ended` is final: nothing after it reaches the app, and end() adds nothing.
  await act(async () => {
    session?.onLifecycleData({ kind: "ended", reason: "session_cap" });
    session?.onLifecycleData(performance("sess_2", "g7", "accepted"));
  });
  await act(async () => session?.end());
  assert.deepEqual(seen.slice(3), ["sess_2/g6:accepted"]);
  assert.deepEqual(invalidations, ["connection_lost", "binding_changed", "ended"]);
  await act(async () => renderer?.unmount());
});

test("a call without externalPerformance is unchanged: no observer, no bridge hook", async () => {
  const errors: VoiceError[] = [];
  let session: RealtimeSessionApi | undefined;
  function Call(): null {
    session = sdk.useRealtimeSession({
      client, session: { avatarId: "ava_test", mode: "voice" }, onVoiceError: (error) => errors.push(error),
    });
    return null;
  }
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => { renderer = create(createElement(Call)); });
  assert.equal(session?.invalidateExternalPerformance, undefined);
  await act(async () => {
    session?.onLifecycleData(performance("sess_1", "g1", "accepted"));
    session?.onLifecycleData(FRAME);
  });
  assert.equal(errors.length, 1);
  await act(async () => renderer?.unmount());
});

// A voice error describes the call it arrived on. The next call starts clean however it starts;
// the call that failed keeps its error after it ends, because that is when the app shows it.
const FATAL = {
  kind: "voice_error", code: "voice_webhook_unauthorized", message: "Your voice webhook answered 401.", status: 401, fatal: true,
};

function renderCall(holdMintFor?: string): {
  current: () => RealtimeSessionApi | undefined;
  render: (props: { avatarId: string; active: boolean }) => Promise<void>;
  unmount: () => Promise<void>;
} {
  let session: RealtimeSessionApi | undefined;
  let mints = 0;
  const minting: AvatarSessionClient = {
    ...client,
    createLiveKitSessionOrBusy: async (request, options) => {
      if (request.avatarId === holdMintFor) return new Promise<never>(() => {});
      const minted = await client.createLiveKitSessionOrBusy(request, options);
      mints += 1;
      return minted.status === "ready" ? { ...minted, grant: { ...minted.grant, session_id: `sess_${mints}` } } : minted;
    },
  };
  function Call({ avatarId, active }: { avatarId: string; active: boolean }): null {
    session = sdk.useRealtimeSession({ client: minting, active, session: { avatarId, mode: "voice" } });
    return null;
  }
  let renderer: ReturnType<typeof create> | undefined;
  return {
    current: () => session,
    render: async (props) => {
      await act(async () => {
        if (renderer) renderer.update(createElement(Call, props));
        else renderer = create(createElement(Call, props));
      });
    },
    unmount: async () => { await act(async () => renderer?.unmount()); },
  };
}

test("deactivating and reactivating starts a call without the previous call's voice error", async () => {
  const call = renderCall();
  await call.render({ avatarId: "ava_test", active: true });
  await act(async () => call.current()?.onLifecycleData(FATAL));
  assert.equal(call.current()?.voiceError?.fatal, true);

  await call.render({ avatarId: "ava_test", active: false });
  assert.equal(call.current()?.voiceError, null, "a deactivated hook still reports the old call's voice error");
  await call.render({ avatarId: "ava_test", active: true });
  assert.equal(call.current()?.voiceError, null, "the new call inherited the previous call's voice error");
  await call.unmount();
});

test("switching the avatar starts a call without the previous call's voice error", async () => {
  const call = renderCall();
  await call.render({ avatarId: "ava_test", active: true });
  await act(async () => call.current()?.onLifecycleData(FATAL));
  assert.equal(call.current()?.voiceError?.fatal, true);

  await call.render({ avatarId: "ava_other", active: true });
  assert.equal(call.current()?.voiceError, null, "the new avatar's call inherited the previous call's voice error");
  await call.unmount();
});

test("the next call's mint, still in flight, already shows no voice error", async () => {
  const call = renderCall("ava_slow");
  await call.render({ avatarId: "ava_test", active: true });
  await act(async () => call.current()?.onLifecycleData(FATAL));

  await call.render({ avatarId: "ava_slow", active: true });
  assert.equal(call.current()?.phase.kind, "requesting");
  assert.equal(call.current()?.voiceError, null, "the call being minted shows the previous call's voice error");
  await call.unmount();
});

test("a redial that lands a new grant starts without the previous grant's voice error", async () => {
  const call = renderCall();
  await call.render({ avatarId: "ava_test", active: true });
  assert.equal(call.current()?.grant?.session_id, "sess_1");
  await act(async () => call.current()?.onLifecycleData(FRAME));
  assert.equal(call.current()?.voiceError?.code, "voice_webhook_timeout");

  await act(async () => call.current()?.reconnect());
  assert.equal(call.current()?.grant?.session_id, "sess_2");
  assert.equal(call.current()?.voiceError, null, "the new grant inherited the previous grant's voice error");
  await call.unmount();
});

test("the call that failed keeps its voice error after it ends", async () => {
  const call = renderCall();
  await call.render({ avatarId: "ava_test", active: true });
  await act(async () => call.current()?.onLifecycleData(FATAL));
  await act(async () => call.current()?.end());
  assert.equal(call.current()?.phase.kind, "ended");
  assert.equal(call.current()?.voiceError?.code, "voice_webhook_unauthorized", "ending the call erased why it ended");
  await call.unmount();
});

// ── AvatarCall: the real `useAvatarCall` against a controlled session ──
const bundle = await build({
  stdin: {
    contents: `import {useAvatarCall} from './avatar-call';
      export const render = (props) => useAvatarCall(props);`,
    resolveDir: new URL("../src/react", import.meta.url).pathname,
  },
  bundle: true, write: false, platform: "node", format: "cjs", packages: "external",
  plugins: [{ name: "controlled-avatar-call", setup(builder) {
    builder.onResolve({ filter: /^(react|\.\/livekit|\.\/avatar-video-surface|\.\/use-realtime-session|\.\/session-lifecycle)$/ }, ({ path }) => ({ path, namespace: "controlled" }));
    builder.onLoad({ filter: /.*/, namespace: "controlled" }, ({ path }) => ({ contents: path === "react"
      ? `export const useRef = (value) => ({ current: value });
         export const useEffect = () => {};
         export const Fragment = Symbol.for("react.fragment");
         export const createElement = (type, props, ...children) => ({ type, props, children });`
      : path === "./use-realtime-session"
        ? "export const useRealtimeSession = (input) => { globalThis.fixture.input = input; return globalThis.fixture.session; };"
        : path === "./session-lifecycle"
          ? "export const SessionLifecycleRoomBridge = () => null; export const useSessionLifecycleRoomBridge = () => null;"
          : path === "./livekit"
            ? "export const RealtimeAvatarLiveKitRoom = () => null;"
            : "export const AvatarVideoSurface = () => null;" }));
  } }],
});

test("AvatarCall hands voice errors to onVoiceError and exposes the last one on the handle", () => {
  const last: VoiceError = { code: "voice_webhook_http_error", message: "Your voice webhook answered 500.", status: 500, fatal: false };
  const fixture: { input?: { onVoiceError?: (error: VoiceError) => void }; session: unknown } = {
    session: {
      phase: { kind: "live" }, clocks: { sessionRemainingMs: null },
      microphone: { status: "on" }, audioPlayback: "allowed",
      startAudio: async () => true, setMicrophoneEnabled: async () => {}, microphoneMuted: false,
      voiceError: last,
    },
  };
  const module: { exports: { render?: (props: AvatarCallProps) => { call: AvatarCallHandle } } } = { exports: {} };
  runInNewContext(bundle.outputFiles[0]!.text, { fixture, module, exports: module.exports, require: createRequire(import.meta.url) });
  const seen: VoiceError[] = [];
  const { call } = module.exports.render!({
    client, avatarId: "ava_test", onVoiceError: (error) => seen.push(error),
  });
  assert.deepEqual(call.voiceError, last);
  fixture.input?.onVoiceError?.(last);
  assert.deepEqual(seen, [last], "AvatarCall did not pass onVoiceError to the session");
});

test("AvatarCall hands externalPerformance to the session unchanged, and omits it when not given", () => {
  const fixture: { input?: { externalPerformance?: ExternalPerformanceObserver }; session: unknown } = {
    session: {
      phase: { kind: "live" }, clocks: { sessionRemainingMs: null },
      microphone: { status: "on" }, audioPlayback: "allowed",
      startAudio: async () => true, setMicrophoneEnabled: async () => {}, microphoneMuted: false, voiceError: null,
    },
  };
  const module: { exports: { render?: (props: AvatarCallProps) => { call: AvatarCallHandle } } } = { exports: {} };
  runInNewContext(bundle.outputFiles[0]!.text, { fixture, module, exports: module.exports, require: createRequire(import.meta.url) });
  const externalPerformance: ExternalPerformanceObserver = { onFrame: () => {}, onInvalidated: () => {} };
  module.exports.render!({ client, avatarId: "ava_test", externalPerformance });
  assert.equal(fixture.input?.externalPerformance, externalPerformance);
  module.exports.render!({ client, avatarId: "ava_test" });
  assert.equal(fixture.input?.externalPerformance, undefined);
});
