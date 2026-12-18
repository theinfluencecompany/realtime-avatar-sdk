import assert from "node:assert/strict";
import { test } from "node:test";
import { Room } from "livekit-client";
import { Encryption_Type } from "@livekit/protocol";
import {
  attachCorrelatedAudio,
  decodeCorrelatedMouthSpans,
  type CorrelatedMouthFrame,
} from "../src/correlated-audio.ts";
import {
  CORRELATED_AUDIO_CONTRACT,
  CORRELATED_MOUTH_CONTRACT,
} from "../../http-client/src/generated/correlated-audio.ts";

const header = {
  version: 1,
  session_id: "session",
  generation_id: "generation",
  utterance_id: "utt_mouth_1",
  stream_id: "stream_1",
  epoch: 1,
  sample_rate: 24000,
  channels: 1,
  encoding: "pcm_s16le",
} as const;

function encodeMouthSpan(sampleOffset: number, samples: number, frames: [number, number, number, number, number][]): Uint8Array {
  const out = new Uint8Array(10 + frames.length * 5);
  const view = new DataView(out.buffer);
  view.setUint32(0, sampleOffset, true);
  view.setUint32(4, samples, true);
  view.setUint16(8, frames.length, true);
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    out[10 + i * 5 + 0] = f[0];
    out[10 + i * 5 + 1] = f[1];
    out[10 + i * 5 + 2] = f[2];
    out[10 + i * 5 + 3] = f[3];
    out[10 + i * 5 + 4] = f[4];
  }
  return out;
}

test("decodeCorrelatedMouthSpans handles split binary chunks and exact quantization", () => {
  const span1 = encodeMouthSpan(0, 4800, [[255, 200, 255, 0, 0], [0, 0, 0, 255, 128]]);
  const span2 = encodeMouthSpan(4800, 2400, [[128, 128, 128, 64, 32]]);
  const joined = new Uint8Array(span1.length + span2.length);
  joined.set(span1, 0);
  joined.set(span2, span1.length);

  // Split right in the middle of span1's payload
  const partA = decodeCorrelatedMouthSpans(joined.subarray(0, 14));
  assert.equal(partA.spans.length, 0);
  assert.equal(partA.rest.length, 14);

  const combined = new Uint8Array(partA.rest.length + (joined.length - 14));
  combined.set(partA.rest, 0);
  combined.set(joined.subarray(14), partA.rest.length);
  const partB = decodeCorrelatedMouthSpans(combined);
  assert.equal(partB.rest.length, 0);
  assert.equal(partB.spans.length, 2);
  assert.equal(partB.spans[0].sampleOffset, 0);
  assert.equal(partB.spans[0].frameCount, 2);
  assert.equal(partB.spans[1].sampleOffset, 4800);
  assert.equal(partB.spans[1].frameCount, 1);
});

test("attachCorrelatedAudio subscribes to rta.mouth.v1 and delivers sample-aligned mouth frames + close on finish", async () => {
  let tick = () => {};
  class Context {
    static current: Context;
    currentTime = 0;
    state = "suspended";
    destination = {};
    onstatechange: (() => void) | null = null;
    constructor() { Context.current = this; }
    async resume() { this.state = "running"; this.onstatechange?.(); }
    async close() { this.state = "closed"; }
    createBuffer(_c: number, length: number) { return { data: new Float32Array(length), getChannelData() { return this.data; } }; }
    createBufferSource() { return { buffer: null, onended: null, connect() {}, disconnect() {}, start() {}, stop() {} }; }
  }
  const savedCtx = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
  const savedRaf = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
  const savedCaf = Object.getOwnPropertyDescriptor(globalThis, "cancelAnimationFrame");
  const savedInt = globalThis.setInterval;
  const savedClr = globalThis.clearInterval;
  Object.defineProperty(globalThis, "AudioContext", { configurable: true, value: Context });
  Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: () => 1 });
  Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, value: () => {} });
  Object.defineProperty(globalThis, "setInterval", { configurable: true, value: (fn: () => void) => { tick = fn; return 1; } });
  Object.defineProperty(globalThis, "clearInterval", { configurable: true, value: () => { tick = () => {}; } });

  const handlers = new Map<string, (reader: unknown, participant: { identity: string }) => void>();
  const unregistered: string[] = [];
  const room = new Room();
  Object.assign(room, {
    state: "connected",
    registerByteStreamHandler(topic: string, fn: (reader: unknown, participant: { identity: string }) => void) { handlers.set(topic, fn); },
    unregisterByteStreamHandler(topic: string) { unregistered.push(topic); handlers.delete(topic); },
    localParticipant: {
      registerRpcMethod() {},
      unregisterRpcMethod() {},
      async performRpc() { return ""; },
    },
    on() { return this; },
    off() { return this; },
  });

  const mouthFrames: CorrelatedMouthFrame[] = [];
  const player = attachCorrelatedAudio(room, {
    sessionId: "session",
    agentIdentity: "agent",
    onPosition() {},
    onInvalidated() {},
    onMouthFrame: (frame) => mouthFrames.push(frame),
  });

  try {
    assert.ok(handlers.has(CORRELATED_AUDIO_CONTRACT.topic));
    assert.ok(handlers.has(CORRELATED_MOUTH_CONTRACT.topic));

    // Deliver paired rta.mouth.v1 span (20 frames = 0.2s @ 100 FPS = 4800 PCM samples @ 24kHz)
    const frames: [number, number, number, number, number][] = Array.from({ length: 20 }, (_, i) =>
      i < 10 ? [255, 255, 255, 0, 0] : [128, 128, 0, 255, 0],
    );
    const mouthBytes = encodeMouthSpan(0, 4800, frames);
    const mouthReader = {
      info: {
        id: `mth_${header.stream_id}`,
        attributes: { "rta.audio": JSON.stringify(header) },
        mimeType: "application/octet-stream",
        name: "mouth",
        topic: CORRELATED_MOUTH_CONTRACT.topic,
        timestamp: 0,
        encryptionType: Encryption_Type.NONE,
      },
      withAbortSignal() {
        return { async *[Symbol.asyncIterator]() { yield mouthBytes; } };
      },
    };
    handlers.get(CORRELATED_MOUTH_CONTRACT.topic)?.(mouthReader, { identity: "agent" });

    // Deliver 0.2s PCM audio (4800 samples = 9600 bytes)
    const audioReader = {
      info: {
        id: header.stream_id,
        attributes: { "rta.audio": JSON.stringify(header) },
        mimeType: "audio/pcm",
        name: "audio",
        topic: CORRELATED_AUDIO_CONTRACT.topic,
        timestamp: 0,
        encryptionType: Encryption_Type.NONE,
      },
      withAbortSignal() {
        return { async *[Symbol.asyncIterator]() { yield new Uint8Array(9600); } };
      },
    };
    handlers.get(CORRELATED_AUDIO_CONTRACT.topic)?.(audioReader, { identity: "agent" });
    await player.startAudio();
    for (let i = 0; i < 20; i++) await Promise.resolve();

    // Advance to t = 0.05s (frame 5 -> open=0.92, jaw=1, spread=+1)
    Context.current.currentTime = 0.05;
    tick();
    await Promise.resolve();
    const first = mouthFrames.find(f => f.speaking);
    assert.ok(first, "expected speaking mouth frame at t=0.05s");
    assert.ok(Math.abs(first.open - 0.92) < 0.01);
    assert.ok(Math.abs(first.jaw - 1.0) < 0.01);
    assert.ok(Math.abs(first.spread - 1.0) < 0.02);

    // Advance to t = 0.15s (frame 15 -> spread=-1, tuck=1)
    Context.current.currentTime = 0.15;
    tick();
    await Promise.resolve();
    const second = mouthFrames.at(-1);
    assert.ok(second && second.speaking);
    assert.ok(Math.abs(second.spread - (-1.0)) < 0.02);
    assert.ok(Math.abs(second.tuck - 1.0) < 0.02);

    // Advance to t = 0.25s (EOF -> mouth closes cleanly!)
    Context.current.currentTime = 0.25;
    tick();
    await Promise.resolve();
    const closed = mouthFrames.at(-1);
    assert.ok(closed && !closed.speaking && closed.open === 0);
  } finally {
    await player.dispose();
    assert.ok(unregistered.includes(CORRELATED_MOUTH_CONTRACT.topic));
    if (savedCtx) Object.defineProperty(globalThis, "AudioContext", savedCtx); else Reflect.deleteProperty(globalThis, "AudioContext");
    if (savedRaf) Object.defineProperty(globalThis, "requestAnimationFrame", savedRaf); else Reflect.deleteProperty(globalThis, "requestAnimationFrame");
    if (savedCaf) Object.defineProperty(globalThis, "cancelAnimationFrame", savedCaf); else Reflect.deleteProperty(globalThis, "cancelAnimationFrame");
    globalThis.setInterval = savedInt;
    globalThis.clearInterval = savedClr;
  }
});
