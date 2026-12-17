import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@livekit/react-native") return { url: "fixture:lk-rn-globals", shortCircuit: true };
    if (specifier === "react-native") return { url: "fixture:rn-globals", shortCircuit: true };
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
  if (typeof platform === "object" && platform !== null) Reflect.set(platform, "OS", "ios");
}

test("registerGlobals preserves host URL and URLSearchParams (including size) and is idempotent", () => {
  resetFixture();
  const hostURL = globalThis.URL;
  const hostURLSearchParams = globalThis.URLSearchParams;
  globals.registerGlobals({ autoConfigureAudioSession: false });
  assert.equal(globalThis.URL, hostURL);
  assert.equal(globalThis.URLSearchParams, hostURLSearchParams);
  assert.equal(new URLSearchParams("a=1&b=2").size, 2);
  assert.equal(Reflect.get(globalThis, "__rtaRegisterCalls"), 1);
  assert.deepEqual(Reflect.get(globalThis, "__rtaRegisterArgs"), [{ autoConfigureAudioSession: false }]);

  globals.registerGlobals({ autoConfigureAudioSession: true });
  assert.equal(Reflect.get(globalThis, "__rtaRegisterCalls"), 1);
});

test("tryEnsureNativeGlobals skips web and auto-registers once when RTCPeerConnection is absent", () => {
  resetFixture();
  const platform: unknown = Reflect.get(globalThis, "__rtaGlobalsPlatform");
  if (typeof platform === "object" && platform !== null) Reflect.set(platform, "OS", "web");
  globals.tryEnsureNativeGlobals();
  assert.equal(Reflect.get(globalThis, "__rtaRegisterCalls"), 0);

  if (typeof platform === "object" && platform !== null) Reflect.set(platform, "OS", "ios");
  globals.tryEnsureNativeGlobals();
  assert.equal(Reflect.get(globalThis, "__rtaRegisterCalls"), 1);
  assert.equal(typeof Reflect.get(globalThis, "RTCPeerConnection"), "function");

  globals.tryEnsureNativeGlobals();
  assert.equal(Reflect.get(globalThis, "__rtaRegisterCalls"), 1);
});
