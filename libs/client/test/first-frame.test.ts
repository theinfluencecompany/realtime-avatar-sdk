import assert from "node:assert/strict";
import { test } from "node:test";
import { TrackEvent } from "livekit-client";
import {
  observeTrackFirstFrame,
  observeVideoElementFirstFrame,
  type AttachableVideoTrack,
  type FirstFrameInfo,
  type ObservableVideoElement,
} from "../src/react/first-frame.ts";

function fakeVideoElement(initial: {
  srcObject?: unknown;
  videoWidth?: number;
  videoHeight?: number;
  readyState?: number;
  withRVFC?: boolean;
} = {}) {
  const listeners = new Map<string, Set<() => void>>();
  let nextHandle = 1;
  const rvfcs = new Map<number, () => void>();
  const video: ObservableVideoElement & {
    srcObject: unknown;
    videoWidth: number;
    videoHeight: number;
    readyState: number;
    emit: (type: string) => void;
    flushRVFC: () => void;
    listenerCount: (type: string) => number;
    pendingRVFC: () => number;
  } = {
    srcObject: initial.srcObject ?? {},
    videoWidth: initial.videoWidth ?? 0,
    videoHeight: initial.videoHeight ?? 0,
    readyState: initial.readyState ?? 0,
    addEventListener(type, listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    ...(initial.withRVFC !== false
      ? {
          requestVideoFrameCallback(cb: () => void) {
            const id = nextHandle++;
            rvfcs.set(id, cb);
            return id;
          },
          cancelVideoFrameCallback(id: number) {
            rvfcs.delete(id);
          },
        }
      : {}),
    emit(type: string) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn();
    },
    flushRVFC() {
      const entries = [...rvfcs.entries()];
      rvfcs.clear();
      for (const [, cb] of entries) cb();
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
    pendingRVFC() {
      return rvfcs.size;
    },
  };
  return video;
}

function fakeTrack(): AttachableVideoTrack & {
  attachedElements: unknown[];
  attach: (el: unknown) => void;
  detach: (el: unknown) => void;
  listenerCount: () => number;
} {
  const listeners = new Map<string, Set<(el: unknown) => void>>();
  const attachedElements: unknown[] = [];
  return {
    attachedElements,
    on(event, listener) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    },
    off(event, listener) {
      listeners.get(event)?.delete(listener);
    },
    attach(el: unknown) {
      attachedElements.push(el);
      for (const fn of [...(listeners.get(TrackEvent.ElementAttached) ?? [])]) fn(el);
    },
    detach(el: unknown) {
      const idx = attachedElements.indexOf(el);
      if (idx >= 0) attachedElements.splice(idx, 1);
      for (const fn of [...(listeners.get(TrackEvent.ElementDetached) ?? [])]) fn(el);
    },
    listenerCount() {
      return [...listeners.values()].reduce((acc, set) => acc + set.size, 0);
    },
  };
}

test("observeVideoElementFirstFrame fires immediately on requestVideoFrameCallback with zero polling", () => {
  const originalSetInterval = globalThis.setInterval;
  globalThis.setInterval = (() => {
    throw new Error("first-frame readiness must not poll with setInterval");
  }) as unknown as typeof setInterval;
  try {
    const video = fakeVideoElement({ videoWidth: 0, videoHeight: 0, readyState: 0, withRVFC: true });
    const seen: FirstFrameInfo[] = [];
    const stop = observeVideoElementFirstFrame(video, (info) => seen.push(info));

    // Early rVFC before decoded frame re-arms without firing.
    video.flushRVFC();
    assert.deepEqual(seen, []);
    assert.equal(video.pendingRVFC(), 1);

    video.videoWidth = 576;
    video.videoHeight = 1024;
    video.readyState = 2;
    video.flushRVFC();
    assert.deepEqual(seen, [{ observation: "video_frame_callback", width: 576, height: 1024 }]);
    assert.equal(video.listenerCount("loadeddata"), 0);
    assert.equal(video.pendingRVFC(), 0);
    stop();
  } finally {
    globalThis.setInterval = originalSetInterval;
  }
});

test("observeVideoElementFirstFrame falls back to loadeddata immediately (e.g. older browser or throttled hidden rVFC)", () => {
  const video = fakeVideoElement({ videoWidth: 0, videoHeight: 0, readyState: 0, withRVFC: false });
  const seen: FirstFrameInfo[] = [];
  observeVideoElementFirstFrame(video, (info) => seen.push(info));

  video.videoWidth = 720;
  video.videoHeight = 1280;
  video.readyState = 2;
  video.emit("loadeddata");
  assert.deepEqual(seen, [{ observation: "loaded_data", width: 720, height: 1280 }]);
  assert.equal(video.listenerCount("loadeddata"), 0);
});

test("observeVideoElementFirstFrame reports already_decoded synchronously unless requireNewFrame is set", () => {
  const video = fakeVideoElement({ videoWidth: 512, videoHeight: 512, readyState: 3 });
  const immediate: FirstFrameInfo[] = [];
  observeVideoElementFirstFrame(video, (info) => immediate.push(info));
  assert.deepEqual(immediate, [{ observation: "already_decoded", width: 512, height: 512 }]);

  const fresh: FirstFrameInfo[] = [];
  observeVideoElementFirstFrame(video, (info) => fresh.push(info), { requireNewFrame: true });
  assert.deepEqual(fresh, []);
  video.flushRVFC();
  assert.deepEqual(fresh, [{ observation: "video_frame_callback", width: 512, height: 512 }]);
});

test("observeTrackFirstFrame binds via TrackEvent.ElementAttached and cleans up all listeners after first frame", () => {
  const track = fakeTrack();
  const seen: FirstFrameInfo[] = [];
  const stop = observeTrackFirstFrame(track, (info) => seen.push(info));

  const video = fakeVideoElement({ videoWidth: 0, videoHeight: 0, readyState: 0 });
  track.attach(video);
  assert.deepEqual(seen, []);

  video.videoWidth = 640;
  video.videoHeight = 960;
  video.readyState = 2;
  video.flushRVFC();

  assert.deepEqual(seen, [{ observation: "video_frame_callback", width: 640, height: 960 }]);
  assert.equal(track.listenerCount(), 0, "track listeners leaked after first frame");
  assert.equal(video.listenerCount("loadeddata"), 0);
  stop();
});
