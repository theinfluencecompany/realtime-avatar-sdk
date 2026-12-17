import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";

// Isolate `@livekit/react-native` and `react-native` so we can verify URL/URLSearchParams
// preservation, idempotence, room-entry auto-guard, and Hermes CompressionStream support.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@livekit/react-native") {
      return { url: "fixture:lk-rn-globals", shortCircuit: true };
    }
    if (specifier === "react-native") {
      return { url: "fixture:rn-globals", shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === "fixture:lk-rn-globals") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export function registerGlobals(options) {
          globalThis.__rtaRegisterCalls = (globalThis.__rtaRegisterCalls ?? 0) + 1;
          (globalThis.__rtaRegisterArgs ??= []).push(options);
          // Simulate react-native-url-polyfill clobbering Expo's URL / URLSearchParams
          // with a stripped polyfill that lacks URLSearchParams.prototype.size.
          globalThis.URL = class PolyfillURL {};
          globalThis.URLSearchParams = class PolyfillURLSearchParams {};
          globalThis.RTCPeerConnection = class MockRTCPeerConnection {};
        }`,
      };
    }
    if (url === "fixture:rn-globals") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export const Platform = (globalThis.__rtaGlobalsPlatform ??= { OS: 'ios' });`,
      };
    }
    return next(url, context);
  },
});

const globals = await import("../src/react-native/globals.ts");
hooks.deregister();

function resetFixture(): void {
  globals.resetGlobalsForTesting();
  Reflect.set(globalThis, "__rtaRegisterCalls", 0);
  Reflect.set(globalThis, "__rtaRegisterArgs", []);
  Reflect.deleteProperty(globalThis, "RTCPeerConnection");
  const platform: unknown = Reflect.get(globalThis, "__rtaGlobalsPlatform");
  if (typeof platform === "object" && platform !== null) {
    Reflect.set(platform, "OS", "ios");
  }
}

test("registerGlobals preserves host URL and URLSearchParams (including URLSearchParams.size) and is idempotent", () => {
  resetFixture();
  const hostURL = globalThis.URL;
  const hostURLSearchParams = globalThis.URLSearchParams;
  const hostCompressionStream = Reflect.get(globalThis, "CompressionStream");
  Reflect.deleteProperty(globalThis, "CompressionStream");
  try {
    globals.registerGlobals({ autoConfigureAudioSession: false });
    assert.equal(globalThis.URL, hostURL, "host URL was overwritten by polyfill");
    assert.equal(
      globalThis.URLSearchParams,
      hostURLSearchParams,
      "host URLSearchParams was overwritten by polyfill",
    );
    assert.equal(new URLSearchParams("a=1&b=2").size, 2);
    assert.equal(Reflect.get(globalThis, "__rtaRegisterCalls"), 1);
    assert.deepEqual(Reflect.get(globalThis, "__rtaRegisterArgs"), [
      { autoConfigureAudioSession: false },
    ]);
    assert.equal(typeof Reflect.get(globalThis, "CompressionStream"), "function");

    // Second call is idempotent: does not re-run underlying LiveKit registration.
    globals.registerGlobals({ autoConfigureAudioSession: true });
    assert.equal(Reflect.get(globalThis, "__rtaRegisterCalls"), 1);

    // Explicit offerWithJoin toggle still applies on subsequent calls.
    globals.registerGlobals({ offerWithJoin: false });
    assert.equal(Reflect.get(globalThis, "CompressionStream"), undefined);
    globals.registerGlobals({ offerWithJoin: true });
    assert.equal(typeof Reflect.get(globalThis, "CompressionStream"), "function");
  } finally {
    globals.resetGlobalsForTesting();
    if (hostCompressionStream !== undefined) {
      Object.defineProperty(globalThis, "CompressionStream", {
        value: hostCompressionStream,
        configurable: true,
        writable: true,
      });
    }
  }
});

test("tryEnsureNativeGlobals auto-registers once when RTCPeerConnection is missing and skips web", () => {
  resetFixture();
  const hostCompressionStream = Reflect.get(globalThis, "CompressionStream");
  Reflect.deleteProperty(globalThis, "CompressionStream");
  try {
    // On web: no-op.
    const platform: unknown = Reflect.get(globalThis, "__rtaGlobalsPlatform");
    if (typeof platform === "object" && platform !== null) Reflect.set(platform, "OS", "web");
    globals.tryEnsureNativeGlobals();
    assert.equal(Reflect.get(globalThis, "__rtaRegisterCalls"), 0);

    // On iOS with missing RTCPeerConnection: automatically registers once.
    if (typeof platform === "object" && platform !== null) Reflect.set(platform, "OS", "ios");
    globals.tryEnsureNativeGlobals();
    assert.equal(Reflect.get(globalThis, "__rtaRegisterCalls"), 1);
    assert.equal(typeof Reflect.get(globalThis, "RTCPeerConnection"), "function");

    // Repeat call is a no-op.
    globals.tryEnsureNativeGlobals();
    assert.equal(Reflect.get(globalThis, "__rtaRegisterCalls"), 1);
  } finally {
    globals.resetGlobalsForTesting();
    if (hostCompressionStream !== undefined) {
      Object.defineProperty(globalThis, "CompressionStream", {
        value: hostCompressionStream,
        configurable: true,
        writable: true,
      });
    }
  }
});

test("Hermes gzip-only CompressionStream compresses realistic SDPs cleanly and rejects deflate-raw", async () => {
  resetFixture();
  const hostCompressionStream = Reflect.get(globalThis, "CompressionStream");
  Reflect.deleteProperty(globalThis, "CompressionStream");
  try {
    assert.equal(globals.ensureOfferWithJoinSupport(true), true);
    const CS = Reflect.get(globalThis, "CompressionStream");
    assert.equal(typeof CS, "function");

    // LiveKit probes `deflate-raw` and expects unsupported runtimes to throw synchronously.
    assert.throws(
      () => Reflect.construct(CS as new (format: string) => unknown, ["deflate-raw"]),
      TypeError,
    );
    assert.throws(
      () => Reflect.construct(CS as new (format: string) => unknown, ["deflate"]),
      TypeError,
    );

    const realisticSdp = [
      "v=0",
      "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
      "s=-",
      "t=0 0",
      "a=group:BUNDLE 0 1 2 3",
      ...Array.from({ length: 18 }, (_, i) => [
        `m=video 9 UDP/TLS/RTP/SAVPF 96 97 98 99 100 101`,
        `c=IN IP4 0.0.0.0`,
        `a=rtcp:9 IN IP4 0.0.0.0`,
        `a=ice-ufrag:abcd${i}`,
        `a=ice-pwd:supersecretpasswordvalue1234567890${i}`,
        `a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99`,
        `a=setup:actpass`,
        `a=mid:${i}`,
        `a=recvonly`,
        `a=rtcp-mux`,
        `a=rtcp-rsize`,
        `a=rtpmap:96 H264/90000`,
        `a=rtcp-fb:96 goog-remb`,
        `a=rtcp-fb:96 transport-cc`,
        `a=rtcp-fb:96 ccm fir`,
        `a=rtcp-fb:96 nack`,
        `a=rtcp-fb:96 nack pli`,
        `a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f`,
      ]).flat(),
    ].join("\r\n");

    const cases: Uint8Array<ArrayBuffer>[] = [
      new Uint8Array(0),
      new Uint8Array([42]),
      new TextEncoder().encode("hello livekit offerWithJoin"),
      new TextEncoder().encode(realisticSdp),
      // Non-compressible pseudorandom bytes
      Uint8Array.from({ length: 4096 }, (_, i) => ((i * 1103515245 + 12345) >>> 16) & 0xff),
    ];

    for (const payload of cases) {
      const stream = Reflect.construct(CS as new (format: string) => CompressionStream, ["gzip"]);
      const writer = stream.writable.getWriter();
      // Write in two slices when non-empty to test multi-chunk assembly.
      if (payload.length > 4) {
        await writer.write(payload.subarray(0, 4));
        await writer.write(payload.subarray(4));
      } else {
        await writer.write(payload);
      }
      await writer.close();

      const reader = stream.readable.getReader();
      const chunks: Uint8Array[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
      const compressed = new Uint8Array(chunks.reduce((acc, c) => acc + c.length, 0));
      let offset = 0;
      for (const c of chunks) {
        compressed.set(c, offset);
        offset += c.length;
      }
      const roundTripped = new Uint8Array(gunzipSync(compressed));
      assert.deepEqual(roundTripped, payload);
      if (payload.length === new TextEncoder().encode(realisticSdp).length) {
        assert.ok(
          compressed.length < payload.length / 2.5,
          `expected SDP to compress >2.5x, got ${payload.length} -> ${compressed.length}`,
        );
      }
    }

    // Disabling removes only our polyfill.
    assert.equal(globals.ensureOfferWithJoinSupport(false), false);
    assert.equal(Reflect.get(globalThis, "CompressionStream"), undefined);

    // Pre-existing host CompressionStream is never overwritten or deleted.
    const fakeHostCS = class HostCompressionStream {};
    Object.defineProperty(globalThis, "CompressionStream", {
      value: fakeHostCS,
      configurable: true,
      writable: true,
    });
    assert.equal(globals.ensureOfferWithJoinSupport(true), true);
    assert.equal(Reflect.get(globalThis, "CompressionStream"), fakeHostCS);
    assert.equal(globals.ensureOfferWithJoinSupport(false), true);
    assert.equal(Reflect.get(globalThis, "CompressionStream"), fakeHostCS);
  } finally {
    globals.resetGlobalsForTesting();
    if (hostCompressionStream !== undefined) {
      Object.defineProperty(globalThis, "CompressionStream", {
        value: hostCompressionStream,
        configurable: true,
        writable: true,
      });
    } else {
      Reflect.deleteProperty(globalThis, "CompressionStream");
    }
  }
});
