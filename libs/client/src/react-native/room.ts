// ---------------------------------------------------------------------------
// RealtimeAvatarLiveKitRoom — the REACT NATIVE twin of the web bridge in
// src/react/livekit.ts. Same job (a thin typed bridge from a Realtime Avatar
// grant into LiveKitRoom), same hard room defaults, two platform differences:
//
//  1. The room component is `@livekit/react-native`'s LiveKitRoom (native
//     WebRTC via @livekit/react-native-webrtc), not the DOM one.
//  2. There is NO RoomAudioRenderer: on native, subscribed remote audio plays
//     through the OS audio session automatically — no <audio> element exists to
//     render. What native needs instead is an ACTIVE audio session, so this
//     bridge starts/stops `AudioSession` around the connected room (opt out
//     with `manageAudioSession={false}` if the app owns session config, e.g.
//     to set an Apple category before connecting).
//
// The app MUST call `registerGlobals()` (re-exported from the ./react-native
// entry) once at startup before any LiveKit code runs — it installs the WebRTC
// globals livekit-client expects.
//
// It also clears the iOS app-wide input mute an earlier call can leave behind
// (see clearStaleInputMute).
// ---------------------------------------------------------------------------
import { useMaybeRoomContext } from "@livekit/components-react";
import { AudioSession, LiveKitRoom, type LiveKitRoomProps } from "@livekit/react-native";
import { AudioDeviceModule, AudioEngineMuteMode } from "@livekit/react-native-webrtc";
import {
  ConnectionState,
  RoomEvent,
  Track,
  type LocalTrackPublication,
  type Participant,
  type RemoteTrack,
  type Room,
  type RoomConnectOptions,
  type TrackPublication,
} from "livekit-client";
import { createElement, useEffect, useRef, useState } from "react";
import type { ReactElement, ReactNode } from "react";
import { Platform } from "react-native";
import { requestedMediaMode, type LiveKitSessionGrant } from "../livekit-grant";
import { cameraPublishOptions } from "../camera";
import { catchUpInitialPublication, useGrantRoom, usePublishPermissionReady } from "../react/grant-room";
import {
  createPrejoinRoom as createBasePrejoinRoom,
  type CreatePrejoinRoomOptions,
  type PrejoinRoomGrant,
  type PrejoinRoomHandle,
} from "../react/prejoin";
import { RTA_MEDIA_MODE_ATTR } from "../wire";
import { tryEnsureNativeGlobals } from "./globals";

export type RealtimeAvatarLiveKitRoomProps = Omit<
  LiveKitRoomProps,
  "serverUrl" | "token" | "connect" | "audio" | "video" | "options"
> & {
  grant: LiveKitSessionGrant | null | undefined;
  connect?: boolean;
  /** Native LiveKit audio publish option. Defaults to server-STT sessions only. */
  audio?: LiveKitRoomProps["audio"];
  /** Native LiveKit video publish option. Defaults to false for avatar calls. */
  video?: LiveKitRoomProps["video"];
  /** Passed directly to LiveKitRoom. */
  options?: LiveKitRoomProps["options"];
  /**
   * Start the OS audio session while the room is connected (and stop it after).
   * Default true — without an active session, iOS plays no call audio. Set false
   * when the app manages `AudioSession` itself (custom category/mode).
   */
  manageAudioSession?: boolean;
  /**
   * Hold the microphone publish until her first video frame (or 12 seconds, or the agent declaring
   * a voice call). Default true on Android, false elsewhere: Android's WebRTC runs every operation
   * on one native thread, where a capture and publish at join queue ahead of her video. The default
   * is false for a grant this entry's `useLiveKitAvatarGrant` minted with `mode: "voice"`; pass
   * false yourself for a voice grant minted any other way, including through `realtime-avatar/react`
   * or copied into a new object, both of which lose the voice default.
   *
   * An explicit enable during the hold (an unmute) publishes at once, and from then on the app owns
   * the microphone: the release does not publish or unmute it again. A mute the app makes while
   * nothing is published leaves no trace LiveKit reports, so mute through the `audio` prop (as
   * `useRealtimeSession`'s `microphoneMuted` does), which the release reads.
   */
  microphoneAfterVideo?: boolean;
  children?: ReactNode;
};

/**
 * Own the native OS audio session for the duration of `enabled`. Split out of
 * the room bridge so an app that composes its own room (imperative Room, custom
 * LiveKitRoom props) can still one-line the session lifecycle.
 */
export function useRealtimeAvatarAudioSession(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    void AudioSession.startAudioSession();
    return () => {
      void AudioSession.stopAudioSession();
    };
  }, [enabled]);
}

const INPUT_LIVE_WAIT_MS = 5_000;
const INPUT_LIVE_POLL_MS = 100;

/**
 * Clear a microphone mute an earlier call left on the whole app, once this call's input is live.
 *
 * iOS 26 keeps ONE input-mute flag per app process, and libwebrtc's audio engine sets it through
 * Voice Processing whenever a send track still attached to a live peer connection is disabled.
 * livekit-client does exactly that when the SERVER closes the room (it stops the microphone track
 * before closing the connection, and on React Native `stop()` only disables it); an app's own
 * mute on a live room takes the same path. The engine is then rebuilt playout-only without
 * writing the flag back, and every later engine assumes it starts unmuted, so later calls
 * publish an unmuted track of digital silence until the app is relaunched or a live unmute
 * happens. A mute and unmute round trip with input live makes the engine write UNMUTED itself.
 *
 * Not public: `RealtimeAvatarLiveKitRoom` runs it, and a composed room uses
 * `useClearStaleInputMute`, which supplies the right `stillWanted`. A no-op off iOS; never throws.
 */
export async function clearStaleInputMute(stillWanted: () => boolean): Promise<void> {
  if (Platform.OS !== "ios") return;
  try {
    // Only the Voice Processing mute writes the app flag; the other modes restart the engine.
    if (AudioDeviceModule.getMuteMode() !== AudioEngineMuteMode.VoiceProcessing) return;
    for (const deadline = Date.now() + INPUT_LIVE_WAIT_MS; !AudioDeviceModule.isRecording(); ) {
      if (Date.now() >= deadline || !stillWanted()) return;
      await new Promise((resolve) => setTimeout(resolve, INPUT_LIVE_POLL_MS));
    }
    if (!stillWanted()) return;
    // Overlapping clears are harmless: each ends on its own unmute, so the last write is false.
    try {
      await AudioDeviceModule.setMicrophoneMuted(true);
    } finally {
      await AudioDeviceModule.setMicrophoneMuted(false);
    }
  } catch {
    // A native refusal, or a method an older binary lacks, leaves the call as it was.
  }
}

/**
 * Run `clearStaleInputMute` each time `room`'s local microphone goes live: when it is published
 * unmuted and when it is unmuted later, for as long as that publication stays published and
 * unmuted and this hook stays mounted.
 */
export function useClearStaleInputMute(room: Room | undefined): void {
  useEffect(() => {
    if (!room) return;
    let mounted = true;
    const local = room.localParticipant;
    const clearIfLive = (publication: TrackPublication | undefined) => {
      if (publication?.source !== Track.Source.Microphone || publication.isMuted) return;
      void clearStaleInputMute(
        () =>
          mounted &&
          !publication.isMuted &&
          local.getTrackPublication(Track.Source.Microphone) === publication,
      );
    };
    const onUnmuted = (publication: TrackPublication, participant: Participant) => {
      if (participant === local) clearIfLive(publication);
    };
    room.on(RoomEvent.LocalTrackPublished, clearIfLive).on(RoomEvent.TrackUnmuted, onUnmuted);
    clearIfLive(local.getTrackPublication(Track.Source.Microphone));
    return () => {
      mounted = false;
      room.off(RoomEvent.LocalTrackPublished, clearIfLive).off(RoomEvent.TrackUnmuted, onUnmuted);
    };
  }, [room]);
}

function StaleInputMuteClearer(): null {
  useClearStaleInputMute(useMaybeRoomContext());
  return null;
}

/**
 * Thin typed bridge from a Realtime Avatar grant into the native LiveKitRoom. Each grant gets its
 * own room (or adopts `room`), which starts connecting on the commit the grant mounts it.
 */
export function RealtimeAvatarLiveKitRoom(props: RealtimeAvatarLiveKitRoomProps): ReactElement {
  // Keep the room and its in-room observers scoped to the grant, as on web.
  return createElement(GrantSegmentRoom, { ...props, key: props.grant?.session_id ?? "no-session" });
}

function GrantSegmentRoom(props: RealtimeAvatarLiveKitRoomProps): ReactElement {
  const {
    grant,
    connect = true,
    audio,
    video = false,
    options,
    manageAudioSession = true,
    microphoneAfterVideo,
    children,
    room: passedRoom,
    connectOptions: callerConnectOptions,
    ...roomProps
  } = props;
  const shouldConnect = Boolean(grant && connect);
  // Ensure React Native WebRTC globals (with URL/URLSearchParams preservation and
  // Hermes offerWithJoin support) are registered before any SDK-managed Room
  // is constructed or connected, so early calls or prejoin never crash on missing
  // `RTCPeerConnection`. Idempotent and a no-op if already registered.
  if (shouldConnect || !passedRoom) tryEnsureNativeGlobals();
  useRealtimeAvatarAudioSession(manageAudioSession && shouldConnect);
  // Same hard defaults as the web bridge, for the same reasons (docs/
  // the video-layering design doc): adaptiveStream selects layers by rendered
  // element size/visibility — the wrong lever for a full-screen avatar whose
  // congestion adaptation is owned by the SFU's BWE + the SDK's quality
  // governor. dynacast is publisher-side and harmless here. `options` spreads
  // last so an adopter can still override both.
  const roomOptions = { adaptiveStream: false, dynacast: true, ...options };
  const connectOptions = nativeConnectOptions(callerConnectOptions);
  const segment = useGrantRoom({ grant, connect: shouldConnect, room: passedRoom, options: roomOptions, connectOptions });
  const canPublish = usePublishPermissionReady(segment.room);
  const publishAudio = audio ?? (grant?.stt_mode === "server");
  const publishVideo = cameraPublishOptions(grant, video);
  const microphoneHeld = useMicrophoneAfterVideo(
    segment.room,
    microphoneAfterVideo ?? (Platform.OS === "android" && requestedMediaMode(grant) !== "voice"),
    shouldConnect,
  );
  // Nothing the SDK runs publishes a microphone while it is held, so one published then is the app's.
  const appOwnsMicrophoneRef = useRef(false);
  useEffect(() => {
    if (!microphoneHeld) return;
    const onPublished = (publication: LocalTrackPublication): void => {
      if (publication.source === Track.Source.Microphone) appOwnsMicrophoneRef.current = true;
    };
    segment.room.on(RoomEvent.LocalTrackPublished, onPublished);
    return () => {
      segment.room.off(RoomEvent.LocalTrackPublished, onPublished);
    };
  }, [microphoneHeld, segment]);
  const onErrorRef = useRef(roomProps.onError);
  onErrorRef.current = roomProps.onError;
  const publishAudioRef = useRef(publishAudio);
  publishAudioRef.current = publishAudio;
  const heldRef = useRef(microphoneHeld);
  useEffect(() => {
    const released = heldRef.current && !microphoneHeld;
    heldRef.current = microphoneHeld;
    // Released after the signal connected (or on an already-connected prejoined room once
    // publish permissions arrive): neither the room component nor the catch-up will
    // publish again, so the release does. Before it, the component publishes the real `audio`.
    // A microphone the app published is the app's, muted or not: one published during the hold,
    // or any publication the room holds now (published before the hold listened). A publish still
    // in flight has no public trace: livekit-client keeps `pendingPublishing` internal.
    const wanted = publishAudioRef.current;
    const local = segment.room.localParticipant;
    const roomReady = segment.signalConnected() || segment.room.state === ConnectionState.Connected;
    if (!released || !wanted || !canPublish || !roomReady || appOwnsMicrophoneRef.current) return;
    if (local.getTrackPublication(Track.Source.Microphone)) return;
    local
      .setMicrophoneEnabled(true, typeof wanted === "boolean" ? undefined : wanted)
      .catch((error: unknown) => onErrorRef.current?.(error instanceof Error ? error : new Error(String(error))));
  }, [microphoneHeld, canPublish, segment]);
  const initialAudio = microphoneHeld || !canPublish ? false : publishAudio;
  const initialVideo = canPublish ? publishVideo : false;
  const initialScreen = canPublish ? roomProps.screen : false;
  return createElement(
    LiveKitRoom,
    {
      ...roomProps,
      room: segment.room,
      connectOptions,
      serverUrl: grant?.livekit_url,
      token: grant?.participant_token,
      connect: shouldConnect,
      audio: initialAudio,
      video: initialVideo,
      screen: initialScreen,
    },
    catchUpInitialPublication(segment, {
      audio: microphoneHeld ? false : publishAudio,
      video: publishVideo,
      screen: roomProps.screen,
      canPublish,
      onError: roomProps.onError,
    }),
    createElement(StaleInputMuteClearer, { key: "stale-input-mute" }),
    children,
  );
}

/**
 * The connect options a native room joins with: the caller's, with `enableSctpSnap` on unless the
 * caller set it.
 *
 * `@livekit/react-native` 3.1+ turns SCTP snap on by shimming the global `RTCPeerConnection`
 * constructor, but livekit-client re-applies its own RTCConfiguration through `setConfiguration`
 * once the join answers (the publisher-offer-with-join path), and `@livekit/react-native-webrtc`
 * builds that configuration from scratch, so the flag reads false again. Carrying it in `rtcConfig`
 * puts it in both: livekit-client copies `rtcConfig` into the constructor and into every
 * `setConfiguration`. WebRTC 144 (the React Native 3.0 stack) has no such key and ignores it.
 */
export function nativeConnectOptions(options: RoomConnectOptions | undefined): RoomConnectOptions {
  const rtcConfig: RTCConfiguration & { enableSctpSnap?: boolean } = { enableSctpSnap: true, ...options?.rtcConfig };
  return { ...options, rtcConfig };
}

/**
 * React Native subscribe-only prejoin room handle with immediate attach semantics.
 * Automatically ensures WebRTC globals are registered (preserving `URL`/`URLSearchParams`
 * and installing Hermes `offerWithJoin` support) before creating/connecting a room, and
 * applies native connect options (`enableSctpSnap: true`).
 */
export function createPrejoinRoom(options: CreatePrejoinRoomOptions = {}): PrejoinRoomHandle {
  const callerBeforeConnect = options.beforeConnect;
  return createBasePrejoinRoom({
    ...options,
    connectOptions: nativeConnectOptions({ autoSubscribe: true, ...options.connectOptions }),
    beforeConnect: () => {
      tryEnsureNativeGlobals();
      callerBeforeConnect?.();
    },
  });
}

export type { CreatePrejoinRoomOptions, PrejoinRoomGrant, PrejoinRoomHandle };

/**
 * The longest an Android call holds its microphone for her first video frame. It bounds the case
 * where no frame ever comes, so the user is never left unheard; it matches the point at which an
 * integration that measured this already tells its user the video is slow.
 */
const MICROPHONE_AFTER_VIDEO_TIMEOUT_MS = 12_000;
/**
 * How often her video receiver's stats are read for a first frame, starting this long after the
 * subscription. No public API reports a remote track's first frame to the room: RTCView's
 * `onDimensionsChange` belongs to whichever view the app renders, and react-native-webrtc's remote
 * `mute`/`unmute` waits three seconds and never reports a track that starts flowing. Every stats
 * read queues on the same Android WebRTC thread the hold keeps free, so reads start only after the
 * subscription's own answer has gone out, and run at most 24 times per video track before the timeout. The cost is
 * up to half a second of extra hold after her first frame.
 */
const FIRST_FRAME_POLL_MS = 500;

/**
 * Whether the microphone publish is still held for her first video frame.
 *
 * Android's react-native-webrtc runs every WebRTC operation on one native thread, so a microphone
 * capture and publish started at join queues beside the avatar video's subscription answer and its
 * first frame. While held, the room publishes no microphone. It is released, once and for good,
 * by the first frame her video receiver reports (`framesDecoded` or `framesReceived` above zero in
 * its inbound-rtp stats, read every {@link FIRST_FRAME_POLL_MS} from that long after the
 * subscription), by the agent declaring a voice call (`rta.media_mode`), or by the timeout, whose
 * clock starts when the room starts connecting.
 */
export function useMicrophoneAfterVideo(room: Room, hold: boolean, connecting: boolean): boolean {
  const [released, setReleased] = useState(false);
  useEffect(() => {
    if (!hold || !connecting || released) return;
    let done = false;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const watched = new Set<RemoteTrack>();
    const release = (): void => {
      if (done) return;
      done = true;
      setReleased(true);
    };
    timers.add(setTimeout(release, MICROPHONE_AFTER_VIDEO_TIMEOUT_MS));
    const watchFrames = (track: RemoteTrack | undefined): void => {
      if (!track || track.kind !== Track.Kind.Video || watched.has(track)) return;
      watched.add(track);
      const schedule = (): void => {
        const timer = setTimeout(() => {
          timers.delete(timer);
          void read();
        }, FIRST_FRAME_POLL_MS);
        timers.add(timer);
      };
      const read = async (): Promise<void> => {
        if (done) return;
        try {
          const report = await track.getRTCStatsReport();
          let frames = 0;
          report?.forEach((stat: { type?: string; framesDecoded?: number; framesReceived?: number }) => {
            if (stat.type === "inbound-rtp") frames = Math.max(frames, stat.framesDecoded ?? 0, stat.framesReceived ?? 0);
          });
          if (frames > 0) return release();
        } catch {
          // A receiver that cannot report stats leaves the release to the timeout.
        }
        if (!done) schedule();
      };
      schedule();
    };
    const readMode = (participant: Participant): void => {
      if (participant.attributes?.[RTA_MEDIA_MODE_ATTR] === "voice") release();
    };
    const onSubscribed = (track: RemoteTrack): void => watchFrames(track);
    const onAttributes = (_changed: Record<string, string>, participant: Participant): void => readMode(participant);
    room
      .on(RoomEvent.TrackSubscribed, onSubscribed)
      .on(RoomEvent.ParticipantConnected, readMode)
      .on(RoomEvent.ParticipantAttributesChanged, onAttributes);
    for (const participant of room.remoteParticipants.values()) {
      readMode(participant);
      for (const publication of participant.videoTrackPublications.values()) watchFrames(publication.track);
    }
    return () => {
      done = true;
      for (const timer of timers) clearTimeout(timer);
      room
        .off(RoomEvent.TrackSubscribed, onSubscribed)
        .off(RoomEvent.ParticipantConnected, readMode)
        .off(RoomEvent.ParticipantAttributesChanged, onAttributes);
    };
  }, [room, hold, connecting, released]);
  return hold && !released;
}
