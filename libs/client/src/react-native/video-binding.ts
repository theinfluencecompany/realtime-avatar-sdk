// ---------------------------------------------------------------------------
// First-class React Native avatar video binding + decoded-frame receiver fallback.
//
// In single-PeerConnection mode, livekit-client preallocates multiple recvonly
// video m-lines (e.g. `initialMediaSectionsVideo = 3`), all presenting live,
// enabled, unmuted `MediaStreamTrack`s. When SFU video frames arrive on a
// receiver before (or without) association with a `RemoteTrackPublication`
// (`has_publication=true / subscribed=false / has_track=false`), picking the
// first receiver is a coin flip that can bind `RTCView` to an idle placeholder.
//
// This module owns that bridge inside the SDK so consumers never touch
// `room.engine` internals:
//  1. Semantic publication track is ALWAYS first choice (with bounded
//     `setSubscribed(true)` / `setEnabled(true)` self-healing for announced
//     publications missing a concrete track).
//  2. Decoded-frame receiver fallback (`framesDecoded`, then `framesReceived`,
//     then `bytesReceived`) runs ONLY while no publication track is bound (or
//     when an explicit `onInventory` telemetry observer is attached), and STOPS
//     immediately once the semantic publication track is bound & producing.
//  3. Receiver stats polling AUTOMATICALLY pauses when `AppState !== "active"`
//     so locked or backgrounded phones never burn battery on `getStats()`.
//  4. A `(room, track)` stability guard (`shownRef`) keeps `producing` true
//     across stream-URL or metadata handoffs on the same native track (iOS &
//     Android), preventing live video from flickering back behind the poster.
// ---------------------------------------------------------------------------
import {
  isTrackReference,
  useConnectionState,
  useRoomContext,
  useTracks,
  useVoiceAssistant,
  type TrackReferenceOrPlaceholder,
} from "@livekit/components-react";
import {
  MediaStream,
  type MediaStreamTrack as NativeMediaStreamTrack,
} from "@livekit/react-native-webrtc";
import {
  ConnectionState,
  ParticipantKind,
  RemoteTrackPublication,
  RoomEvent,
  Track,
  type Room,
} from "livekit-client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState, Platform } from "react-native";
import type { FirstFrameInfo } from "../react/first-frame";

/** Default fallback receiver inventory poll cadence while foregrounded and unbound. */
export const DEFAULT_NATIVE_RECEIVER_POLL_MS = 500;
/** Default upper bound for a single native `receiver.getStats()` call. */
export const DEFAULT_RECEIVER_STATS_TIMEOUT_MS = 1_500;

/** Inbound RTP video evidence extracted from one receiver's stats report. */
export type InboundVideoEvidence = Readonly<{
  bytesReceived: number;
  framesDecoded: number;
  framesReceived: number;
  frameWidth: number;
  frameHeight: number;
}>;

const NO_INBOUND_VIDEO: InboundVideoEvidence = {
  bytesReceived: 0,
  framesDecoded: 0,
  framesReceived: 0,
  frameWidth: 0,
  frameHeight: 0,
};

/** One live video receiver candidate with the decoder evidence used to rank it. */
export type NativeVideoReceiverCandidate = Readonly<{
  track: NativeMediaStreamTrack;
  publicationId?: string;
  inbound: InboundVideoEvidence;
  measured: boolean;
}>;

/** Telemetry observation emitted per receiver sample when `onInventory` is supplied. */
export type NativeVideoReceiverObservation = Readonly<{
  trackId: string;
  publicationId?: string;
  inbound: InboundVideoEvidence;
  measured: boolean;
}>;

/** How the bound native video track was resolved. */
export type NativeVideoBindingOrigin = "publication" | "receiver";

/** Resolved native video track + stream metadata ready for `RTCView`. */
export type NativeAvatarVideoBinding = Readonly<{
  track: NativeMediaStreamTrack;
  streamURL?: string;
  publicationSid?: string;
  participantIdentity?: string;
  origin: NativeVideoBindingOrigin;
}>;

/** Live video receiver discovered on a room's peer-connection transceivers. */
export type RoomVideoReceiver = Readonly<{
  receiver: RTCRtpReceiver;
  track: NativeMediaStreamTrack;
  publicationId?: string;
}>;

/** Identity pair pinning a native track whose pixels have already rendered. */
export type NativeShownTrack = Readonly<{
  room: object;
  track: object;
}>;

// ── Narrow runtime guards (zero `as` casts over untyped WebRTC / engine surfaces) ──

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function finiteNonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function isNativeTrackLike(value: unknown): value is NativeMediaStreamTrack {
  if (!isRecord(value)) return false;
  return (
    typeof value["id"] === "string" &&
    typeof value["kind"] === "string" &&
    typeof value["readyState"] === "string"
  );
}

function isNativeMediaStream(value: unknown): value is MediaStream {
  if (typeof MediaStream === "function" && value instanceof MediaStream) return true;
  return isRecord(value) && typeof value["toURL"] === "function";
}

function isStatsCapableReceiver(value: unknown): value is RTCRtpReceiver {
  return isRecord(value) && "track" in value;
}

function isIterableStats(value: unknown): value is Iterable<unknown> {
  return isRecord(value) && Symbol.iterator in value;
}

function statsValues(report: unknown): unknown[] {
  if (!report) return [];
  if (isRecord(report) && typeof report["forEach"] === "function") {
    const out: unknown[] = [];
    const forEach = report["forEach"];
    Reflect.apply(forEach, report, [
      (entry: unknown) => {
        out.push(entry);
      },
    ]);
    return out;
  }
  if (Array.isArray(report)) return report;
  if (isIterableStats(report)) {
    const out: unknown[] = [];
    for (const item of report) {
      out.push(Array.isArray(item) && item.length >= 2 ? item[1] : item);
    }
    return out;
  }
  return [];
}

/**
 * Extract the strongest `inbound-rtp` video counters from a WebRTC stats report.
 * Accepts `RTCStatsReport`, `Map`, arrays, or generic iterables of stat records.
 */
export function parseInboundVideoStats(report: unknown): InboundVideoEvidence | null {
  let best: InboundVideoEvidence | null = null;
  for (const raw of statsValues(report)) {
    if (!isRecord(raw) || raw["type"] !== "inbound-rtp") continue;
    const kind = raw["kind"] ?? raw["mediaType"];
    const isVideo =
      kind === "video" ||
      (kind === undefined &&
        (typeof raw["framesDecoded"] === "number" ||
          typeof raw["framesReceived"] === "number" ||
          typeof raw["frameWidth"] === "number"));
    if (!isVideo) continue;
    const found: InboundVideoEvidence = {
      bytesReceived: finiteNonNegative(raw["bytesReceived"]),
      framesDecoded: finiteNonNegative(raw["framesDecoded"]),
      framesReceived: finiteNonNegative(raw["framesReceived"]),
      frameWidth: finiteNonNegative(raw["frameWidth"]),
      frameHeight: finiteNonNegative(raw["frameHeight"]),
    };
    if (
      best === null ||
      found.framesDecoded > best.framesDecoded ||
      (found.framesDecoded === best.framesDecoded && found.framesReceived > best.framesReceived) ||
      (found.framesDecoded === best.framesDecoded &&
        found.framesReceived === best.framesReceived &&
        found.bytesReceived > best.bytesReceived)
    ) {
      best = found;
    }
  }
  return best;
}

/**
 * Pick the active video receiver from a room's preallocated recvonly video m-lines.
 * Evidence wins over slot order: decoded frames first, then received frames, then
 * received bytes, and only when no stats exist yet the first live candidate.
 */
export function selectBestVideoReceiver(
  candidates: readonly NativeVideoReceiverCandidate[],
): NativeVideoReceiverCandidate | undefined {
  const live = candidates.filter(
    ({ track }) => track.readyState === "live" && track.enabled && !track.muted,
  );
  if (live.length === 0) return undefined;
  const sorted = [...live].sort(
    (a, b) =>
      b.inbound.framesDecoded - a.inbound.framesDecoded ||
      b.inbound.framesReceived - a.inbound.framesReceived ||
      b.inbound.bytesReceived - a.inbound.bytesReceived,
  );
  return sorted[0];
}

/**
 * Pure policy deciding whether fallback receiver `getStats()` polling should run.
 * - Never polls when the app is backgrounded or inactive (`appActive === false`).
 * - Stops fallback polling once the semantic publication track is bound, unless
 *   an explicit telemetry observer (`hasObservers`) requested continuous inventory.
 */
export function shouldPollFallbackReceivers(input: {
  appActive: boolean;
  hasBoundPublicationTrack: boolean;
  hasObservers: boolean;
}): boolean {
  if (!input.appActive) return false;
  if (input.hasBoundPublicationTrack && !input.hasObservers) return false;
  return true;
}

/**
 * Pure stability rule for native `RTCView` producing state across stream-URL or
 * metadata handoffs on the SAME `(room, track)`.
 *
 * `RTCView` may not repeat `onDimensionsChange` when re-bound to another stream
 * carrying a native track it has already decoded. Keeping `producing` true while
 * `(room, track)` is unchanged prevents live video from re-covering behind the
 * poster on iOS and Android.
 */
export function resolveNativeFrameStability(
  previous: NativeShownTrack | null,
  current: { room: object; track: object | undefined; connected: boolean },
): { keepShown: boolean; nextShown: NativeShownTrack | null } {
  if (!current.connected || !current.track) {
    return { keepShown: false, nextShown: null };
  }
  if (previous && previous.room === current.room && previous.track === current.track) {
    return { keepShown: true, nextShown: previous };
  }
  return { keepShown: false, nextShown: null };
}

/**
 * Collect every live video receiver on a LiveKit room's peer-connection transceivers.
 * Encapsulates the narrow `@internal` engine read inside the SDK so app code stays
 * strictly on public SDK APIs.
 */
export function collectRoomVideoReceivers(room: Room): RoomVideoReceiver[] {
  const engine: unknown = Reflect.get(room, "engine");
  if (!isRecord(engine)) return [];
  const pcManager = engine["pcManager"];
  if (!isRecord(pcManager)) return [];
  const getTrackId =
    typeof engine["getTrackIdForReceiver"] === "function" ? engine["getTrackIdForReceiver"] : null;

  const seen = new Set<object>();
  const found: RoomVideoReceiver[] = [];
  for (const transport of [pcManager["subscriber"], pcManager["publisher"]]) {
    if (!isRecord(transport) || typeof transport["getTransceivers"] !== "function") continue;
    const rawTransceivers: unknown = Reflect.apply(transport["getTransceivers"], transport, []);
    if (!Array.isArray(rawTransceivers)) continue;
    for (const transceiver of rawTransceivers) {
      if (!isRecord(transceiver)) continue;
      const receiver = transceiver["receiver"];
      if (!isStatsCapableReceiver(receiver) || seen.has(receiver)) continue;
      const track: unknown = receiver.track;
      if (!isNativeTrackLike(track) || track.kind !== "video" || track.readyState === "ended") {
        continue;
      }
      seen.add(receiver);
      let publicationId: string | undefined;
      if (getTrackId) {
        try {
          const id: unknown = Reflect.apply(getTrackId, engine, [receiver]);
          if (typeof id === "string" && id.length > 0) publicationId = id;
        } catch {
          // An unmapped m-line is still selectable by decoder evidence.
        }
      }
      found.push({ receiver, track, ...(publicationId ? { publicationId } : {}) });
    }
  }
  return found;
}

const inFlightReceiverStats = new WeakMap<object, Promise<unknown>>();

/**
 * Deduplicated, timeout-bounded `receiver.getStats()` reader. A timeout stops
 * waiting without stacking another native WebRTC stats call on a receiver whose
 * prior read has not settled.
 */
export function readReceiverStatsOnce(
  receiver: RTCRtpReceiver,
  timeoutMs: number = DEFAULT_RECEIVER_STATS_TIMEOUT_MS,
): Promise<unknown> {
  if (typeof receiver.getStats !== "function") return Promise.resolve(null);
  let read = inFlightReceiverStats.get(receiver);
  if (!read) {
    let started: Promise<unknown>;
    try {
      started = Promise.resolve(receiver.getStats());
    } catch (error) {
      started = Promise.reject(error);
    }
    const clear = (): void => {
      inFlightReceiverStats.delete(receiver);
    };
    void started.then(clear, clear);
    inFlightReceiverStats.set(receiver, started);
    read = started;
  }
  if (!(timeoutMs > 0 && Number.isFinite(timeoutMs))) {
    return read.catch(() => null);
  }
  return new Promise<unknown>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(null);
    }, timeoutMs);
    read.then(
      (report) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(report);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

async function inventoryVideoReceivers(
  room: Room,
  statsTimeoutMs: number,
): Promise<NativeVideoReceiverCandidate[]> {
  const receivers = collectRoomVideoReceivers(room);
  if (receivers.length === 0) return [];
  const measured = await Promise.all(
    receivers.map(async ({ receiver, track, publicationId }): Promise<NativeVideoReceiverCandidate> => {
      const report = await readReceiverStatsOnce(receiver, statsTimeoutMs);
      const inbound = report !== null ? parseInboundVideoStats(report) : null;
      return {
        track,
        ...(publicationId ? { publicationId } : {}),
        inbound: inbound ?? NO_INBOUND_VIDEO,
        measured: report !== null,
      };
    }),
  );
  return measured.sort(
    (a, b) =>
      b.inbound.framesDecoded - a.inbound.framesDecoded ||
      b.inbound.framesReceived - a.inbound.framesReceived ||
      b.inbound.bytesReceived - a.inbound.bytesReceived,
  );
}

/** Track React Native foreground/background state (`AppState === "active"`). */
export function useAppActive(): boolean {
  const [active, setActive] = useState<boolean>(() => {
    const current = AppState?.currentState;
    return current === undefined || current === "active";
  });
  useEffect(() => {
    if (typeof AppState?.addEventListener !== "function") return;
    const current = AppState.currentState;
    if (current !== undefined) setActive(current === "active");
    const subscription = AppState.addEventListener("change", (nextState) => {
      setActive(nextState === "active");
    });
    return () => {
      subscription?.remove?.();
    };
  }, []);
  return active;
}

export type UseNativeReceiverVideoTrackOptions = {
  /**
   * Whether fallback receiver polling is enabled. Pass `false` once the semantic
   * publication track is bound & producing so `getStats()` polling stops completely.
   * Default `true`.
   */
  enabled?: boolean;
  /** Poll cadence while enabled and foregrounded (ms). Default 500. */
  pollIntervalMs?: number;
  /** Upper bound for each native `receiver.getStats()` read (ms). Default 1500. */
  statsTimeoutMs?: number;
  /** Optional observer called with every receiver inventory sample. */
  onInventory?: (observations: readonly NativeVideoReceiverObservation[], startedAtMs: number) => void;
};

/**
 * Fallback receiver video track selector for React Native LiveKit rooms where
 * incoming SFU video frames decode on a preallocated recvonly m-line before a
 * `RemoteTrackPublication` exposes its concrete track.
 *
 * Automatically pauses all `getStats()` polling when `AppState !== "active"` and
 * stops polling completely when `enabled === false`.
 */
export function useNativeReceiverVideoTrack(
  options: UseNativeReceiverVideoTrackOptions = {},
): NativeMediaStreamTrack | undefined {
  const {
    enabled = true,
    pollIntervalMs = DEFAULT_NATIVE_RECEIVER_POLL_MS,
    statsTimeoutMs = DEFAULT_RECEIVER_STATS_TIMEOUT_MS,
    onInventory,
  } = options;
  const room = useRoomContext();
  const appActive = useAppActive();
  const [candidates, setCandidates] = useState<NativeVideoReceiverCandidate[]>([]);
  const signatureRef = useRef("");
  const onInventoryRef = useRef(onInventory);
  onInventoryRef.current = onInventory;

  const active = enabled && appActive && (Platform.OS === "ios" || Platform.OS === "android");

  useEffect(() => {
    if (!active) {
      if (!enabled) {
        signatureRef.current = "";
        setCandidates([]);
      }
      return;
    }
    let cancelled = false;
    let running = false;

    const refresh = (): void => {
      if (cancelled || running) return;
      running = true;
      const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
      void inventoryVideoReceivers(room, statsTimeoutMs)
        .then((next) => {
          running = false;
          if (cancelled) return;
          const observer = onInventoryRef.current;
          if (observer) {
            const observations: NativeVideoReceiverObservation[] = next.map(
              ({ track, publicationId, inbound, measured }) => ({
                trackId: track.id,
                ...(publicationId ? { publicationId } : {}),
                inbound,
                measured,
              }),
            );
            try {
              observer(observations, startedAt);
            } catch {
              // Telemetry observers must never disrupt track selection.
            }
          }
          const signature = next
            .map(
              ({ track, inbound }) =>
                `${track.id}:${track.readyState}:${track.enabled}:${track.muted}:${
                  inbound.framesDecoded > 0
                    ? "decoding"
                    : inbound.framesReceived > 0
                      ? "framed"
                      : inbound.bytesReceived > 0
                        ? "receiving"
                        : "idle"
                }`,
            )
            .join("|");
          if (signature === signatureRef.current) return;
          signatureRef.current = signature;
          setCandidates(next);
        })
        .catch(() => {
          running = false;
        });
    };

    const events = [
      RoomEvent.Connected,
      RoomEvent.Reconnected,
      RoomEvent.TrackSubscribed,
      RoomEvent.TrackMuted,
      RoomEvent.TrackUnmuted,
      RoomEvent.TrackStreamStateChanged,
    ];
    for (const event of events) room.on(event, refresh);
    const poll = setInterval(refresh, Math.max(100, pollIntervalMs));
    refresh();

    return () => {
      cancelled = true;
      clearInterval(poll);
      for (const event of events) room.off(event, refresh);
    };
  }, [room, active, enabled, pollIntervalMs, statsTimeoutMs]);

  return selectBestVideoReceiver(candidates)?.track;
}

const SUBSCRIPTION_RETRY_DELAYS_MS = [1_500, 5_000] as const;

export type UseNativeAvatarVideoBindingOptions = {
  /** Fallback receiver poll cadence while unbound and foregrounded (ms). Default 500. */
  pollIntervalMs?: number;
  /** Upper bound for each native `receiver.getStats()` read (ms). Default 1500. */
  statsTimeoutMs?: number;
  /** Optional observer for receiver inventory samples (keeps polling active while foregrounded). */
  onInventory?: (observations: readonly NativeVideoReceiverObservation[], startedAtMs: number) => void;
  /** Fires once per `(room, track)` when the first decoded pixels land in `RTCView`. */
  onFirstFrameRendered?: (info: FirstFrameInfo) => void;
};

export type NativeAvatarVideoBindingResult = Readonly<{
  /** The resolved native video binding (semantic publication first, else decoded receiver). */
  binding: NativeAvatarVideoBinding | undefined;
  /** The resolved `streamURL` ready to pass directly to `RTCView`. */
  streamURL: string | undefined;
  /** The semantic LiveKit track reference when available (for playout delay / badge dimensions). */
  videoTrack: TrackReferenceOrPlaceholder | undefined;
  /**
   * Stable producing state for the bound native track. Once non-zero pixels have
   * rendered for `(room, track)`, stream/metadata handoffs on the same track never
   * reset this to `false`.
   */
  producing: boolean;
  /** First rendered frame info for the current `(room, track)`, or `null` before first frame. */
  firstFrame: FirstFrameInfo | null;
  /** Wire to `RTCView`'s `onDimensionsChange` to confirm decoded pixels and lock stability. */
  onDimensionsChange: (width: number, height: number) => void;
}>;

/**
 * First-class React Native avatar video binding hook.
 *
 * Combines:
 *  1. Semantic publication track resolution (preferring `useVoiceAssistant().videoTrack`,
 *     then subscribed remote agent/video publications, with automatic `setSubscribed(true)`
 *     self-healing on announced-but-unsubscribed publications).
 *  2. Decoded-frame receiver fallback (`useNativeReceiverVideoTrack`) that automatically
 *     STOPS polling once the semantic publication track is bound and PAUSES polling when
 *     `AppState !== "active"`.
 *  3. Safe wrapper `MediaStream` lifecycle (`release(false)` on cleanup so LiveKit's remote
 *     track stays alive) when binding a streamless receiver track.
 *  4. Same-track `shownRef` stability guard on both iOS and Android + unified
 *     `onFirstFrameRendered` callback.
 */
export function useNativeAvatarVideoBinding(
  options: UseNativeAvatarVideoBindingOptions = {},
): NativeAvatarVideoBindingResult {
  const { pollIntervalMs, statsTimeoutMs, onInventory, onFirstFrameRendered } = options;
  const room = useRoomContext();
  const connectionState = useConnectionState();
  const connected = connectionState === ConnectionState.Connected;
  const { videoTrack: assistantVideoTrack } = useVoiceAssistant();
  const announced = useTracks(
    [Track.Source.Camera, Track.Source.ScreenShare, Track.Source.Unknown],
    { onlySubscribed: false },
  );
  const remoteVideos = useMemo(
    () =>
      announced.filter(
        ({ participant, publication }) =>
          !participant.isLocal && publication.kind === Track.Kind.Video,
      ),
    [announced],
  );

  // Self-heal announced remote video publications whose concrete track did not attach.
  const remoteVideosRef = useRef(remoteVideos);
  remoteVideosRef.current = remoteVideos;
  const announcedSignature = remoteVideos
    .map(({ participant, publication }) => `${participant.identity}:${publication.trackSid}`)
    .sort()
    .join("|");
  useEffect(() => {
    if (!announcedSignature) return;
    const ensureSubscribed = (): void => {
      for (const { publication } of remoteVideosRef.current) {
        if (!(publication instanceof RemoteTrackPublication)) continue;
        if (publication.track == null || !publication.isSubscribed) {
          publication.setSubscribed(true);
        }
        if (!publication.isEnabled) {
          publication.setEnabled(true);
        }
      }
    };
    ensureSubscribed();
    const timers = SUBSCRIPTION_RETRY_DELAYS_MS.map((delay) =>
      setTimeout(ensureSubscribed, delay),
    );
    return () => {
      for (const timer of timers) clearTimeout(timer);
    };
  }, [announcedSignature]);

  const hasTrack = (candidate: TrackReferenceOrPlaceholder | undefined): boolean =>
    candidate?.publication?.track?.mediaStreamTrack != null;

  const videoTrack = useMemo<TrackReferenceOrPlaceholder | undefined>(() => {
    if (hasTrack(assistantVideoTrack)) return assistantVideoTrack;
    return (
      remoteVideos.find(
        (c) =>
          c.participant.kind === ParticipantKind.AGENT &&
          hasTrack(c) &&
          !c.publication.isMuted,
      ) ??
      remoteVideos.find((c) => hasTrack(c) && !c.publication.isMuted) ??
      remoteVideos.find((c) => c.participant.kind === ParticipantKind.AGENT && hasTrack(c)) ??
      remoteVideos.find((c) => hasTrack(c)) ??
      remoteVideos.find((c) => c.participant.kind === ParticipantKind.AGENT) ??
      remoteVideos[0] ??
      assistantVideoTrack
    );
  }, [assistantVideoTrack, remoteVideos]);

  const publicationTrack = isTrackReference(videoTrack) ? videoTrack.publication.track : undefined;
  const rawPublicationMediaTrack: unknown = publicationTrack?.mediaStreamTrack;
  const publicationNativeTrack = isNativeTrackLike(rawPublicationMediaTrack)
    ? rawPublicationMediaTrack
    : undefined;
  const rawPublicationStream: unknown = publicationTrack?.mediaStream;
  const publicationStreamURL = isNativeMediaStream(rawPublicationStream)
    ? rawPublicationStream.toURL()
    : undefined;

  const hasBoundPublicationTrack =
    publicationNativeTrack !== undefined && publicationNativeTrack.readyState !== "ended";

  // Stop fallback receiver polling as soon as the semantic publication track is bound & producing
  // (unless a caller explicitly registered `onInventory` for continuous telemetry).
  const fallbackPollEnabled =
    connected && (!hasBoundPublicationTrack || onInventory !== undefined);
  const receiverTrack = useNativeReceiverVideoTrack({
    enabled: fallbackPollEnabled,
    pollIntervalMs,
    statsTimeoutMs,
    onInventory,
  });

  const resolvedTrack = hasBoundPublicationTrack ? publicationNativeTrack : receiverTrack;
  const origin: NativeVideoBindingOrigin = hasBoundPublicationTrack ? "publication" : "receiver";

  const binding = useMemo<NativeAvatarVideoBinding | undefined>(() => {
    if (!resolvedTrack) return undefined;
    return {
      track: resolvedTrack,
      ...(publicationStreamURL && origin === "publication"
        ? { streamURL: publicationStreamURL }
        : {}),
      ...(videoTrack?.publication?.trackSid
        ? { publicationSid: videoTrack.publication.trackSid }
        : {}),
      ...(videoTrack?.participant?.identity
        ? { participantIdentity: videoTrack.participant.identity }
        : {}),
      origin,
    };
  }, [
    resolvedTrack,
    publicationStreamURL,
    origin,
    videoTrack?.publication?.trackSid,
    videoTrack?.participant?.identity,
  ]);

  // Wrap a streamless native track in a locally owned MediaStream, releasing ONLY the wrapper
  // (`release(false)`) on cleanup so LiveKit's remote track remains alive for the room.
  const [wrapperStream, setWrapperStream] = useState<{
    track: NativeMediaStreamTrack;
    url: string;
  } | null>(null);
  const directStreamURL = binding?.streamURL;
  useEffect(() => {
    if (directStreamURL || !resolvedTrack) {
      setWrapperStream(null);
      return;
    }
    if (typeof MediaStream !== "function") return;
    const stream = new MediaStream([resolvedTrack]);
    const url = stream.toURL();
    const timer = setTimeout(() => {
      setWrapperStream({ track: resolvedTrack, url });
    }, 0);
    return () => {
      clearTimeout(timer);
      stream.release(false);
    };
  }, [room, resolvedTrack, directStreamURL]);

  const streamURL =
    directStreamURL ??
    (wrapperStream && wrapperStream.track === resolvedTrack ? wrapperStream.url : undefined);

  // Stability guard (`shownRef`): once a native track has rendered pixels in this room,
  // stream-URL or metadata handoffs on the SAME track never reset `producing` to `false`.
  const shownRef = useRef<NativeShownTrack | null>(null);
  const reportedRef = useRef<NativeShownTrack | null>(null);
  const onFirstFrameRef = useRef(onFirstFrameRendered);
  onFirstFrameRef.current = onFirstFrameRendered;
  const [producing, setProducing] = useState(false);
  const [firstFrame, setFirstFrame] = useState<FirstFrameInfo | null>(null);

  useEffect(() => {
    const { keepShown, nextShown } = resolveNativeFrameStability(shownRef.current, {
      room,
      track: resolvedTrack,
      connected,
    });
    shownRef.current = nextShown;
    if (!keepShown) {
      reportedRef.current = null;
      setProducing(false);
      setFirstFrame(null);
    }
  }, [room, resolvedTrack, connected]);

  const onDimensionsChange = useCallback(
    (width: number, height: number): void => {
      if (!connected || !resolvedTrack || width <= 0 || height <= 0) return;
      shownRef.current = { room, track: resolvedTrack };
      setProducing(true);
      if (
        reportedRef.current?.room === room &&
        reportedRef.current.track === resolvedTrack
      ) {
        return;
      }
      reportedRef.current = { room, track: resolvedTrack };
      const info: FirstFrameInfo = { observation: "dimensions", width, height };
      setFirstFrame(info);
      onFirstFrameRef.current?.(info);
    },
    [room, resolvedTrack, connected],
  );

  return {
    binding,
    streamURL,
    videoTrack,
    producing,
    firstFrame,
    onDimensionsChange,
  };
}
