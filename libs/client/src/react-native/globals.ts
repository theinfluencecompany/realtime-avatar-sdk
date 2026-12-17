// ---------------------------------------------------------------------------
// Safe, idempotent React Native global bootstrap + Hermes offer-with-join.
//
// `@livekit/react-native`'s `registerGlobals()` unconditionally calls
// `setupURLPolyfill()`, overwriting Expo / React Native's native `URL` and
// `URLSearchParams` with a polyfill that lacks `URLSearchParams.prototype.size`
// (and breaks standard query parsing in host apps). It is also not idempotent:
// calling it twice double-shims `RTCPeerConnection` and registers duplicate iOS
// audio-session observers.
//
// On Hermes, `CompressionStream` is absent, which makes livekit-client skip
// `isPublisherOfferWithJoinSupported()` and pay an extra SDP signaling RTT on
// every join. A gzip-only `CompressionStream` (throwing `TypeError` for any
// other format so LiveKit's `deflate-raw` probe still reads unsupported) unlocks
// single-RTT joins with zero runtime dependencies.
// ---------------------------------------------------------------------------
import {
  registerGlobals as livekitRegisterGlobals,
  type RegisterGlobalsOptions,
} from "@livekit/react-native";
import { Platform } from "react-native";

export type NativeRegisterGlobalsOptions = RegisterGlobalsOptions & {
  /**
   * Install a gzip-only `CompressionStream` polyfill when the runtime lacks one
   * (e.g. Hermes), enabling LiveKit's publisher-offer-with-join single-RTT join.
   * Any non-`"gzip"` format throws `TypeError`, so LiveKit's `deflate-raw` probe
   * still reads unsupported and data streams remain uncompressed. Default `true`.
   */
  offerWithJoin?: boolean;
};

// ── Pure RFC 1952 gzip + RFC 1951 fixed-Huffman LZ77 encoder (zero deps) ──

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = CRC32_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
];
const LENGTH_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];

function reverseBits(code: number, bits: number): number {
  let out = 0;
  for (let i = 0; i < bits; i++) {
    out = (out << 1) | ((code >>> i) & 1);
  }
  return out;
}

// Precompute bit-reversed fixed Huffman codes (RFC 1951 section 3.2.6).
const LIT_CODES = new Uint16Array(288);
const LIT_BITS = new Uint8Array(288);
for (let i = 0; i <= 143; i++) {
  LIT_CODES[i] = reverseBits(0x30 + i, 8);
  LIT_BITS[i] = 8;
}
for (let i = 144; i <= 255; i++) {
  LIT_CODES[i] = reverseBits(0x190 + (i - 144), 9);
  LIT_BITS[i] = 9;
}
for (let i = 256; i <= 279; i++) {
  LIT_CODES[i] = reverseBits(i - 256, 7);
  LIT_BITS[i] = 7;
}
for (let i = 280; i <= 287; i++) {
  LIT_CODES[i] = reverseBits(0xc0 + (i - 280), 8);
  LIT_BITS[i] = 8;
}

const DIST_CODES = new Uint8Array(30);
for (let i = 0; i < 30; i++) DIST_CODES[i] = reverseBits(i, 5);

const HASH_BITS = 13;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const WINDOW_SIZE = 32_768;
const MAX_MATCH = 258;
const MIN_MATCH = 3;

function hash3(data: Uint8Array, pos: number): number {
  return (
    (Math.imul((data[pos] << 10) ^ (data[pos + 1] << 5) ^ data[pos + 2], 2654435761) >>>
      (32 - HASH_BITS)) &
    HASH_MASK
  );
}

function lengthCodeIndex(len: number): number {
  if (len === 258) return 28;
  let lo = 0;
  let hi = 27;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (LENGTH_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function distCodeIndex(dist: number): number {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (DIST_BASE[mid] <= dist) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * Compress bytes into a standard RFC 1952 gzip frame using RFC 1951 fixed-Huffman LZ77.
 * Zero runtime dependencies; compresses typical WebRTC SDPs ~3.5-4x so LiveKit's
 * `?join_request=` URL stays compact under proxy URL length limits.
 */
export function gzipEncode(input: Uint8Array): Uint8Array {
  const bytes: number[] = [0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff];
  let bitBuf = 0;
  let bitLen = 0;

  const writeBits = (value: number, count: number): void => {
    bitBuf |= value << bitLen;
    bitLen += count;
    while (bitLen >= 8) {
      bytes.push(bitBuf & 0xff);
      bitBuf >>>= 8;
      bitLen -= 8;
    }
  };

  // BFINAL = 1, BTYPE = 01 (fixed Huffman) -> LSB-first bits 1, 1, 0 = 0b011.
  writeBits(0b011, 3);

  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(input.length).fill(-1);
  const n = input.length;
  let pos = 0;

  while (pos < n) {
    let bestLen = 0;
    let bestDist = 0;
    if (pos + MIN_MATCH <= n) {
      const h = hash3(input, pos);
      let candidate = head[h];
      prev[pos] = candidate;
      head[h] = pos;
      let chain = 0;
      const limit = Math.max(0, pos - WINDOW_SIZE);
      const maxLen = Math.min(MAX_MATCH, n - pos);
      while (candidate >= limit && chain < 24) {
        if (
          input[candidate] === input[pos] &&
          input[candidate + 1] === input[pos + 1] &&
          input[candidate + 2] === input[pos + 2]
        ) {
          let len = MIN_MATCH;
          while (len < maxLen && input[candidate + len] === input[pos + len]) len++;
          if (len > bestLen) {
            bestLen = len;
            bestDist = pos - candidate;
            if (len === maxLen) break;
          }
        }
        candidate = prev[candidate];
        chain++;
      }
    }

    if (bestLen >= MIN_MATCH) {
      const lIdx = lengthCodeIndex(bestLen);
      const lSym = 257 + lIdx;
      writeBits(LIT_CODES[lSym], LIT_BITS[lSym]);
      if (LENGTH_EXTRA[lIdx] > 0) writeBits(bestLen - LENGTH_BASE[lIdx], LENGTH_EXTRA[lIdx]);
      const dIdx = distCodeIndex(bestDist);
      writeBits(DIST_CODES[dIdx], 5);
      if (DIST_EXTRA[dIdx] > 0) writeBits(bestDist - DIST_BASE[dIdx], DIST_EXTRA[dIdx]);
      // Insert skipped positions into the hash chain for subsequent matches.
      const end = Math.min(pos + bestLen, n - MIN_MATCH + 1);
      for (let i = pos + 1; i < end; i++) {
        const h = hash3(input, i);
        prev[i] = head[h];
        head[h] = i;
      }
      pos += bestLen;
    } else {
      const lit = input[pos];
      writeBits(LIT_CODES[lit], LIT_BITS[lit]);
      pos++;
    }
  }

  // End-of-block symbol (256).
  writeBits(LIT_CODES[256], LIT_BITS[256]);
  if (bitLen > 0) bytes.push(bitBuf & 0xff);

  const checksum = crc32(input);
  const size = input.length >>> 0;
  bytes.push(
    checksum & 0xff,
    (checksum >>> 8) & 0xff,
    (checksum >>> 16) & 0xff,
    (checksum >>> 24) & 0xff,
    size & 0xff,
    (size >>> 8) & 0xff,
    (size >>> 16) & 0xff,
    (size >>> 24) & 0xff,
  );
  return new Uint8Array(bytes);
}

function toBytes(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  throw new TypeError("GzipCompressionStream expects a BufferSource chunk");
}

class GzipCompressionStream {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;

  constructor(format: string) {
    if (format !== "gzip") {
      throw new TypeError(`Unsupported compression format: ${format}`);
    }
    const chunks: Uint8Array[] = [];
    let output: ReadableStreamDefaultController<Uint8Array> | undefined;
    this.readable = new ReadableStream<Uint8Array>({
      start: (controller) => {
        output = controller;
      },
    });
    this.writable = new WritableStream<Uint8Array>({
      write: (chunk) => {
        chunks.push(toBytes(chunk));
      },
      close: () => {
        let total = 0;
        for (const chunk of chunks) total += chunk.byteLength;
        const input = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          input.set(chunk, offset);
          offset += chunk.byteLength;
        }
        output?.enqueue(gzipEncode(input));
        output?.close();
      },
      abort: (reason) => {
        output?.error(reason);
      },
    });
  }
}

/**
 * Enable or disable the SDK's gzip-only `CompressionStream` polyfill so LiveKit
 * can send the WebRTC offer inside the join request on runtimes lacking
 * `CompressionStream` (such as React Native's Hermes engine).
 *
 * - Never overwrites an existing host `CompressionStream`.
 * - Passing `false` removes `globalThis.CompressionStream` only if this helper installed it.
 * - Returns `true` when a `CompressionStream` is available on `globalThis` afterwards.
 */
export function ensureOfferWithJoinSupport(enabled = true): boolean {
  const existing: unknown = Reflect.get(globalThis, "CompressionStream");
  if (!enabled) {
    if (existing === GzipCompressionStream) {
      Reflect.deleteProperty(globalThis, "CompressionStream");
    }
    return typeof Reflect.get(globalThis, "CompressionStream") !== "undefined";
  }
  if (typeof existing !== "undefined") return true;
  if (typeof ReadableStream !== "function" || typeof WritableStream !== "function") {
    return false;
  }
  Object.defineProperty(globalThis, "CompressionStream", {
    value: GzipCompressionStream,
    configurable: true,
    writable: true,
  });
  return true;
}

// ── Idempotent, URL-preserving React Native global registration ──

let globalsRegistered = false;

/**
 * Register LiveKit's React Native WebRTC globals safely and idempotently.
 *
 * Improvements over raw `@livekit/react-native`'s `registerGlobals`:
 * 1. Preserves host `globalThis.URL` and `globalThis.URLSearchParams` (so Expo's
 *    `URLSearchParams.size` and standard URL getters are never clobbered).
 * 2. Idempotent: repeat calls do not double-shim `RTCPeerConnection` or attach
 *    duplicate iOS audio-session observers.
 * 3. Installs gzip-only `CompressionStream` on Hermes by default (`offerWithJoin: true`)
 *    so joins avoid an extra SDP signaling round trip.
 * 4. No-op for native WebRTC globals when running on `Platform.OS === "web"`.
 */
export function registerGlobals(options?: NativeRegisterGlobalsOptions): void {
  const offerWithJoin = options?.offerWithJoin;
  if (Platform.OS === "web") {
    if (offerWithJoin !== undefined) ensureOfferWithJoinSupport(offerWithJoin);
    return;
  }
  if (globalsRegistered) {
    if (offerWithJoin !== undefined) ensureOfferWithJoinSupport(offerWithJoin);
    return;
  }
  const prevURL = globalThis.URL;
  const prevURLSearchParams = globalThis.URLSearchParams;
  const livekitOptions: RegisterGlobalsOptions | undefined =
    options?.autoConfigureAudioSession !== undefined
      ? { autoConfigureAudioSession: options.autoConfigureAudioSession }
      : undefined;
  try {
    livekitRegisterGlobals(livekitOptions);
  } finally {
    if (prevURL !== undefined) globalThis.URL = prevURL;
    if (prevURLSearchParams !== undefined) globalThis.URLSearchParams = prevURLSearchParams;
  }
  globalsRegistered = true;
  ensureOfferWithJoinSupport(offerWithJoin ?? true);
}

/**
 * Automatic room-entry guard used internally by `RealtimeAvatarLiveKitRoom` and
 * `createPrejoinRoom` on React Native so an early room or prejoin connect never
 * crashes with missing `RTCPeerConnection` globals.
 *
 * - No-op if `registerGlobals()` already ran, if `Platform.OS === "web"`, or if
 *   the host already installed `globalThis.RTCPeerConnection`.
 * - Swallows errors when the native WebRTC binary is absent (e.g. non-device test
 *   runtimes); explicit `registerGlobals()` still throws loudly.
 */
export function tryEnsureNativeGlobals(): void {
  if (globalsRegistered || Platform.OS === "web") return;
  if (typeof Reflect.get(globalThis, "RTCPeerConnection") !== "undefined") return;
  try {
    registerGlobals();
  } catch {
    // Non-device runtimes (e.g. Node tests without the native binary) cannot register
    // native WebRTC globals; let the caller's room stub proceed.
  }
}

/** Internal test reset; not re-exported from the public package entry. */
export function resetGlobalsForTesting(): void {
  globalsRegistered = false;
  ensureOfferWithJoinSupport(false);
}
