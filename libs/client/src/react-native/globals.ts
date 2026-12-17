import {
  registerGlobals as livekitRegisterGlobals,
  type RegisterGlobalsOptions,
} from "@livekit/react-native";
import { Platform } from "react-native";

let registered = false;

/**
 * Safe, idempotent React Native global registration: preserves host `URL` and
 * `URLSearchParams` (e.g. Expo's `URLSearchParams.size`) and avoids double-shimming
 * `RTCPeerConnection` or duplicate iOS audio-session observers on repeat calls.
 */
export function registerGlobals(options?: RegisterGlobalsOptions): void {
  if (registered || Platform.OS === "web") return;
  const prevURL = globalThis.URL;
  const prevURLSearchParams = globalThis.URLSearchParams;
  try {
    livekitRegisterGlobals(options);
  } finally {
    if (prevURL !== undefined) globalThis.URL = prevURL;
    if (prevURLSearchParams !== undefined) globalThis.URLSearchParams = prevURLSearchParams;
  }
  registered = true;
}

/** Auto-guard before SDK-managed Room creation/connect on native. Swallows errors off-device. */
export function tryEnsureNativeGlobals(): void {
  if (registered || Platform.OS === "web") return;
  if (typeof Reflect.get(globalThis, "RTCPeerConnection") !== "undefined") return;
  try {
    registerGlobals();
  } catch {
    // Non-device runtimes (e.g. Node tests) lack the native WebRTC binary.
  }
}

/** Internal test reset; not re-exported from the public package entry. */
export function resetGlobalsForTesting(): void {
  registered = false;
}
