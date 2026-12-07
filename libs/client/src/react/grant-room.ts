// ---------------------------------------------------------------------------
// The Room one grant owns, connected on the commit the grant mounts it. Shared by
// the web and the React Native `RealtimeAvatarLiveKitRoom`.
//
// LiveKit's room component (`useLiveKitRoom`, @livekit/components-react) adopts its
// Room in one commit's effect and calls `connect` in the NEXT commit's effect, after
// the whole in-room tree has rendered and run its own effects. Passing `room` does not
// move that: the passed room is still put into state from an effect. So the segment
// builds (or adopts) its Room and starts `connect` itself, on the grant's commit, and
// the component's later `connect` joins that attempt: livekit-client returns the
// in-flight `connectFuture` for a connect on a connecting room, and resolves at once on
// a connected one. Unmount disconnects through the component's own cleanup.
//
// Starting early opens one gap, closed by `CatchUpInitialPublication`: the component
// publishes the caller's `audio`/`video`/`screen` from a `SignalConnected` listener it
// registers in that second commit, and a signal connect that lands before then would
// otherwise publish nothing — a call that connects and never hears the user.
// ---------------------------------------------------------------------------
import { createElement, useEffect, useRef } from "react";
import type { ReactElement } from "react";
import { Room, RoomEvent, type RoomConnectOptions, type RoomOptions } from "livekit-client";
import type { LiveKitRoomProps } from "@livekit/components-react";
import type { LiveKitSessionGrant } from "../livekit-grant";

/** One grant's room, and whether this segment's own connect has reached the signal server. */
export type GrantRoom = Readonly<{
  room: Room;
  /** True from `SignalConnected` for the connect this segment started until the room disconnects. */
  signalConnected: () => boolean;
}>;

/**
 * The Room for one grant, connecting on the commit that mounts it. Mount the caller keyed on
 * the grant's session: one room per grant.
 *
 * - `room` adopts a caller's room; otherwise one is built from `options` (LiveKit ignores
 *   `options` beside a passed room, so the segment's own room has to carry them itself).
 * - `connect: false` with a grant prepares the connection with the grant's token on this same
 *   room (`prepareConnection(url, token)`): on LiveKit Cloud that resolves and pins the region the
 *   later `connect` dials, which only works on the instance that connects. With `connect: true`
 *   it is not called: `connect` itself fetches the region settings, and a `prepareConnection`
 *   racing it cannot pin anything (it only writes the region while the room is disconnected).
 */
export function useGrantRoom(input: {
  grant: Pick<LiveKitSessionGrant, "livekit_url" | "participant_token"> | null | undefined;
  connect: boolean;
  room: Room | undefined;
  options: RoomOptions;
  connectOptions: RoomConnectOptions | undefined;
}): GrantRoom {
  const ownedRef = useRef<Room | null>(null);
  const room = input.room ?? (ownedRef.current ??= new Room(input.options));
  const signalRef = useRef(false);
  const connectOptionsRef = useRef(input.connectOptions);
  connectOptionsRef.current = input.connectOptions;
  const url = input.grant?.livekit_url;
  const token = input.grant?.participant_token;
  const { connect } = input;
  useEffect(() => {
    if (!url || !token) return;
    if (!connect) {
      void room.prepareConnection(url, token);
      return;
    }
    const onSignalConnected = (): void => {
      signalRef.current = true;
    };
    const onDisconnected = (): void => {
      signalRef.current = false;
    };
    room.on(RoomEvent.SignalConnected, onSignalConnected).on(RoomEvent.Disconnected, onDisconnected);
    room.connect(url, token, connectOptionsRef.current).catch(() => {
      // Not reported here: the room component's own connect shares this attempt (or starts its
      // own after it failed) and reports the failure through `onError`.
    });
    return () => {
      room.off(RoomEvent.SignalConnected, onSignalConnected).off(RoomEvent.Disconnected, onDisconnected);
    };
  }, [room, connect, url, token]);
  const segmentRef = useRef<GrantRoom | null>(null);
  if (segmentRef.current?.room !== room) {
    segmentRef.current = { room, signalConnected: () => signalRef.current };
  }
  return segmentRef.current;
}

type InitialPublication = Pick<LiveKitRoomProps, "audio" | "video" | "screen" | "onError">;

/**
 * Publish what the room component would have published at `SignalConnected`, when the signal
 * connected before the component listened. Render it as the FIRST child inside the room
 * component: it mounts in the commit that adopts the room, and its effect runs before the
 * component's own effects in that same synchronous flush. So either the signal already connected
 * (this publishes) or the component's listener is in place before any network event can run (the
 * component publishes). Exactly one of the two acts, on the same arguments.
 */
export function CatchUpInitialPublication(props: InitialPublication & { segment: GrantRoom }): null {
  const latest = useRef(props);
  latest.current = props;
  useEffect(() => {
    const { segment, audio, video, screen, onError } = latest.current;
    if (!segment.signalConnected()) return;
    const participant = segment.room.localParticipant;
    Promise.all([
      participant.setMicrophoneEnabled(!!audio, typeof audio !== "boolean" ? audio : undefined),
      participant.setCameraEnabled(!!video, typeof video !== "boolean" ? video : undefined),
      participant.setScreenShareEnabled(!!screen, typeof screen !== "boolean" ? screen : undefined),
    ]).catch((error: unknown) => {
      onError?.(error instanceof Error ? error : new Error(String(error)));
    });
  }, []);
  return null;
}

/** `CatchUpInitialPublication` as an element, keyed so it never shifts a caller's children. */
export function catchUpInitialPublication(
  segment: GrantRoom,
  publication: InitialPublication,
): ReactElement {
  return createElement(CatchUpInitialPublication, { key: "initial-publication", segment, ...publication });
}
