// ---------------------------------------------------------------------------
// Zero-poll first-frame readiness for avatar video.
//
// On web, attaches directly to LiveKit's `TrackEvent.ElementAttached` and the
// `<video>` element's `requestVideoFrameCallback` / `loadeddata` events — zero
// `setInterval` polling lag. Shared `FirstFrameInfo` / `FirstFrameObservation`
// types unify web and React Native `onFirstFrameRendered` callbacks.
// ---------------------------------------------------------------------------
import { useRoomContext, useVoiceAssistant } from "@livekit/components-react";
import {
  ConnectionState,
  RoomEvent,
  Track,
  TrackEvent,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
} from "livekit-client";
import { useEffect, useRef, useState } from "react";

/** How the client observed that the first avatar video frame arrived. */
export type FirstFrameObservation =
  | "video_frame_callback"
  | "loaded_data"
  | "already_decoded"
  | "dimensions"
  | "stats";

/** Structured payload delivered to `onFirstFrameRendered` on both web and React Native. */
export type FirstFrameInfo = Readonly<{
  observation: FirstFrameObservation;
  width: number;
  height: number;
}>;

/** Minimal structural `<video>` surface needed by {@link observeVideoElementFirstFrame}. */
export type ObservableVideoElement = {
  readonly srcObject: unknown;
  readonly videoWidth: number;
  readonly videoHeight: number;
  readonly readyState: number;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
  requestVideoFrameCallback?: (callback: () => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

/** Minimal structural track surface needed by {@link observeTrackFirstFrame}. */
export type AttachableVideoTrack = {
  readonly attachedElements: readonly unknown[];
  on: (event: TrackEvent.ElementAttached | TrackEvent.ElementDetached, listener: (el: unknown) => void) => unknown;
  off: (event: TrackEvent.ElementAttached | TrackEvent.ElementDetached, listener: (el: unknown) => void) => unknown;
};

function isObservableVideoElement(value: unknown): value is ObservableVideoElement {
  if (typeof value !== "object" || value === null) return false;
  if (typeof HTMLVideoElement === "function" && value instanceof HTMLVideoElement) return true;
  return (
    "videoWidth" in value &&
    typeof value.videoWidth === "number" &&
    "readyState" in value &&
    typeof value.readyState === "number" &&
    "addEventListener" in value &&
    typeof value.addEventListener === "function" &&
    "removeEventListener" in value &&
    typeof value.removeEventListener === "function"
  );
}

/**
 * Observe a single `<video>` element until its first decoded/presented frame lands.
 * Uses `requestVideoFrameCallback` + `loadeddata` (zero polling) and cleans up
 * immediately once fired or disposed.
 */
export function observeVideoElementFirstFrame(
  video: ObservableVideoElement,
  onFrame: (info: FirstFrameInfo) => void,
  options?: {
    requireNewFrame?: boolean;
    isCurrent?: () => boolean;
  },
): () => void {
  const requireNewFrame = options?.requireNewFrame ?? false;
  const isCurrent = options?.isCurrent ?? (() => true);
  let done = false;
  let frameCallbackId: number | null = null;

  const hasDecodedFrame = (): boolean =>
    Boolean(video.srcObject) && video.videoWidth > 0 && video.readyState >= 2;

  const cleanup = (): void => {
    video.removeEventListener("loadeddata", onLoadedData);
    if (frameCallbackId !== null && typeof video.cancelVideoFrameCallback === "function") {
      video.cancelVideoFrameCallback(frameCallbackId);
    }
    frameCallbackId = null;
  };

  const finish = (observation: FirstFrameObservation): void => {
    if (done || !isCurrent() || !hasDecodedFrame()) return;
    done = true;
    cleanup();
    onFrame({
      observation,
      width: video.videoWidth,
      height: video.videoHeight,
    });
  };

  const onLoadedData = (): void => {
    finish("loaded_data");
  };

  const onFrameCallback = (): void => {
    frameCallbackId = null;
    finish("video_frame_callback");
    if (!done && typeof video.requestVideoFrameCallback === "function") {
      frameCallbackId = video.requestVideoFrameCallback(onFrameCallback);
    }
  };

  if (!requireNewFrame && isCurrent() && hasDecodedFrame()) {
    finish("already_decoded");
  } else {
    video.addEventListener("loadeddata", onLoadedData);
    if (typeof video.requestVideoFrameCallback === "function") {
      frameCallbackId = video.requestVideoFrameCallback(onFrameCallback);
    }
  }

  return () => {
    done = true;
    cleanup();
  };
}

/**
 * Observe a LiveKit remote video track for its first rendered frame via
 * `TrackEvent.ElementAttached` + `requestVideoFrameCallback` / `loadeddata`.
 * Fires at most once and never polls.
 */
export function observeTrackFirstFrame(
  track: AttachableVideoTrack,
  onFrame: (info: FirstFrameInfo) => void,
  options?: {
    requireNewFrame?: boolean;
    isCurrent?: () => boolean;
  },
): () => void {
  let done = false;
  let observedEl: ObservableVideoElement | null = null;
  let stopElement: (() => void) | null = null;

  const stopWatchingElement = (): void => {
    stopElement?.();
    stopElement = null;
    observedEl = null;
  };

  const onAttached = (element: unknown): void => {
    if (done || !isObservableVideoElement(element) || element === observedEl) return;
    stopWatchingElement();
    observedEl = element;
    stopElement = observeVideoElementFirstFrame(
      element,
      (info) => {
        if (done) return;
        done = true;
        teardown();
        onFrame(info);
      },
      {
        requireNewFrame: options?.requireNewFrame,
        isCurrent: () =>
          !done &&
          (options?.isCurrent ? options.isCurrent() : true) &&
          track.attachedElements.includes(element),
      },
    );
  };

  const onDetached = (element: unknown): void => {
    if (element !== observedEl) return;
    stopWatchingElement();
    if (!done) {
      for (const attached of track.attachedElements) {
        if (attached !== element && isObservableVideoElement(attached)) {
          onAttached(attached);
          break;
        }
      }
    }
  };

  const teardown = (): void => {
    stopWatchingElement();
    track.off(TrackEvent.ElementAttached, onAttached);
    track.off(TrackEvent.ElementDetached, onDetached);
  };

  track.on(TrackEvent.ElementAttached, onAttached);
  track.on(TrackEvent.ElementDetached, onDetached);
  for (const element of track.attachedElements) {
    if (done) break;
    onAttached(element);
  }

  return () => {
    done = true;
    teardown();
  };
}

/**
 * React hook (web) reporting the agent's first rendered avatar video frame via
 * `TrackEvent.ElementAttached` + `requestVideoFrameCallback` / `loadeddata` (zero polling).
 * Must be rendered inside a LiveKit `RoomContext`.
 */
export function useAvatarFirstFrame(
  onFirstFrameRendered?: (info: FirstFrameInfo) => void,
): FirstFrameInfo | null {
  const room = useRoomContext();
  const { videoTrack } = useVoiceAssistant();
  const [firstFrame, setFirstFrame] = useState<FirstFrameInfo | null>(null);
  const callbackRef = useRef(onFirstFrameRendered);
  callbackRef.current = onFirstFrameRendered;
  const assistantTrack = videoTrack?.publication?.track;

  useEffect(() => {
    setFirstFrame(null);
    let frameSeen = false;
    let reconnecting = false;
    let requireNewFrame = false;
    let currentTrack: Track | null = null;
    let stopTrack: (() => void) | null = null;

    const unfollow = (): void => {
      stopTrack?.();
      stopTrack = null;
      currentTrack = null;
    };

    const follow = (track: Track): void => {
      if (frameSeen || reconnecting || track === currentTrack) return;
      unfollow();
      currentTrack = track;
      stopTrack = observeTrackFirstFrame(
        track,
        (info) => {
          if (frameSeen) return;
          frameSeen = true;
          unfollow();
          setFirstFrame(info);
          callbackRef.current?.(info);
        },
        {
          requireNewFrame,
          isCurrent: () => room.state === ConnectionState.Connected && currentTrack === track,
        },
      );
    };

    const scanRoom = (): void => {
      if (frameSeen || reconnecting) return;
      if (assistantTrack && assistantTrack.kind === Track.Kind.Video) {
        follow(assistantTrack);
        return;
      }
      for (const participant of room.remoteParticipants.values()) {
        if (!participant.isAgent) continue;
        for (const publication of participant.videoTrackPublications.values()) {
          if (publication.track) {
            follow(publication.track);
            return;
          }
        }
      }
    };

    const onSubscribed = (
      track: RemoteTrack,
      _publication: RemoteTrackPublication,
      participant: RemoteParticipant,
    ): void => {
      if (track.kind !== Track.Kind.Video || !participant.isAgent) return;
      follow(track);
    };

    const onReconnecting = (): void => {
      if (reconnecting) return;
      reconnecting = true;
      frameSeen = false;
      requireNewFrame = true;
      setFirstFrame(null);
      unfollow();
    };

    const onReconnected = (): void => {
      if (!reconnecting) return;
      reconnecting = false;
      scanRoom();
    };

    const onDisconnected = (): void => {
      reconnecting = false;
      frameSeen = false;
      requireNewFrame = false;
      setFirstFrame(null);
      unfollow();
    };

    room
      .on(RoomEvent.TrackSubscribed, onSubscribed)
      .on(RoomEvent.Connected, scanRoom)
      .on(RoomEvent.Reconnecting, onReconnecting)
      .on(RoomEvent.Reconnected, onReconnected)
      .on(RoomEvent.Disconnected, onDisconnected);
    scanRoom();

    return () => {
      unfollow();
      room
        .off(RoomEvent.TrackSubscribed, onSubscribed)
        .off(RoomEvent.Connected, scanRoom)
        .off(RoomEvent.Reconnecting, onReconnecting)
        .off(RoomEvent.Reconnected, onReconnected)
        .off(RoomEvent.Disconnected, onDisconnected);
    };
  }, [room, assistantTrack]);

  return firstFrame;
}
