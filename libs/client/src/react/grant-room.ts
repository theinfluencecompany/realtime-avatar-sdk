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
// a connected one.
//
// Disconnecting is split the same way. Once the component has adopted the room, its own
// unmount cleanup disconnects it. Before that (the segment unmounts in the render its own
// first commit triggered: the call is hidden or ended, the grant rotates) the component
// never registered that cleanup, so the segment disconnects the room it started connecting.
// It decides one microtask after its cleanup: StrictMode replays a mount's effects (run,
// cleanup, run) inside one synchronous flush, and the replay re-claims the room first.
//
// Starting early opens one gap, closed by `CatchUpInitialPublication`: the component
// publishes the caller's `audio`/`video`/`screen` from a `SignalConnected` listener it
// registers in that second commit, and a signal connect that lands before then would
// otherwise publish nothing — a call that connects and never hears the user.
// ---------------------------------------------------------------------------
import { createElement, useEffect, useRef, useState } from "react";
import type { ReactElement } from "react";
import {
  ConnectionState,
  Room,
  RoomEvent,
  type Participant,
  type RoomConnectOptions,
  type RoomOptions,
} from "livekit-client";
import type { LiveKitRoomProps } from "@livekit/components-react";
import type { LiveKitSessionGrant } from "../livekit-grant";

/** One grant's room, and whether this segment's own connect has reached the signal server. */
export type GrantRoom = Readonly<{
  room: Room;
  /** True from `SignalConnected` for the connect this segment started until the room disconnects. */
  signalConnected: () => boolean;
  /** Called from inside the room component once it adopted the room: its unmount disconnects it from then on. */
  adopted: () => void;
}>;

/**
 * The effect run that last asked a room to connect. `started` is whether the SDK started that
 * connect (the room was disconnected), so a room the caller connected is never disconnected
 * here; `released` is set by the run's cleanup, whose check runs one microtask later.
 */
type ConnectClaim = { url: string; token: string; started: boolean; released: boolean };
const connectClaims = new WeakMap<Room, ConnectClaim>();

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
  const adoptedRef = useRef(false);
  useEffect(() => {
    if (!url || !token) return;
    if (!connect) {
      void room.prepareConnection(url, token);
      return;
    }
    // A claim whose cleanup ran but whose check has not: StrictMode's replay of this same run,
    // or another segment handed the same room before its component adopted it. A room this
    // segment's component adopted is the component's: a new token for it (same session, so the
    // segment stays mounted) goes through LiveKit's own connect, never a disconnect here.
    const pending = connectClaims.get(room);
    const inherited = pending?.released === true && pending.started && !adoptedRef.current;
    const sameGrant = pending?.url === url && pending.token === token;
    // A different grant's attempt still in flight would be joined, not replaced, by this
    // connect: end it first. livekit-client runs a connect after a disconnect called before it.
    if (inherited && !sameGrant) void room.disconnect();
    const claim: ConnectClaim = {
      url,
      token,
      started: inherited || room.state === ConnectionState.Disconnected,
      released: false,
    };
    connectClaims.set(room, claim);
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
      claim.released = true;
      void Promise.resolve().then(() => {
        if (connectClaims.get(room) !== claim) return;
        connectClaims.delete(room);
        if (claim.started && !adoptedRef.current) void room.disconnect();
      });
    };
  }, [room, connect, url, token]);
  const segmentRef = useRef<GrantRoom | null>(null);
  if (segmentRef.current?.room !== room) {
    adoptedRef.current = false;
    segmentRef.current = {
      room,
      signalConnected: () => signalRef.current,
      adopted: () => {
        adoptedRef.current = true;
      },
    };
  }
  return segmentRef.current;
}

/**
 * Whether `room.localParticipant` is currently permitted to publish media.
 *
 * Returns `true` for ordinary rooms (`permissions` undefined or `canPublish !== false`).
 * For a subscribe-only prejoined room (`permissions.canPublish === false`), returns `false`
 * until `RoomEvent.ParticipantPermissionsChanged` grants `canPublish: true` — letting the
 * room mount and render incoming remote audio/video immediately at t=0 without waiting on
 * `canPublish` or triggering a permission-denied publish error.
 */
export function usePublishPermissionReady(room: Room): boolean {
  const [canPublish, setCanPublish] = useState<boolean>(
    () => room.localParticipant.permissions?.canPublish !== false,
  );
  useEffect(() => {
    const sync = (): void => {
      setCanPublish(room.localParticipant.permissions?.canPublish !== false);
    };
    sync();
    const onPermissions = (_previous: unknown, participant: Participant): void => {
      if (participant === room.localParticipant) sync();
    };
    room
      .on(RoomEvent.ParticipantPermissionsChanged, onPermissions)
      .on(RoomEvent.Connected, sync);
    return () => {
      room
        .off(RoomEvent.ParticipantPermissionsChanged, onPermissions)
        .off(RoomEvent.Connected, sync);
    };
  }, [room]);
  return canPublish;
}

type InitialPublication = Pick<LiveKitRoomProps, "audio" | "video" | "screen" | "onError"> & {
  /** Whether local publishing is currently permitted (false while a subscribe-only prejoin upgrades). */
  canPublish?: boolean;
};

/**
 * Publish what the room component would have published at `SignalConnected`, when:
 *  - the signal connected before the component listened, OR
 *  - an already-connected subscribe-only prejoined room later receives `canPublish: true`.
 *
 * Render it as the FIRST child inside the room component: it mounts in the commit that adopts
 * the room, and its effect runs before the component's own effects in that same synchronous flush.
 * So either the signal already connected (this publishes) or the component's listener is in place
 * before any network event can run (the component publishes). Exactly one of the two acts, on the
 * same arguments. Its mount is also how the segment learns the component adopted the room, and so
 * owns disconnecting it.
 */
export function CatchUpInitialPublication(props: InitialPublication & { segment: GrantRoom }): null {
  const latest = useRef(props);
  latest.current = props;
  const publishedRef = useRef(false);
  const canPublish = props.canPublish ?? true;
  useEffect(() => {
    latest.current.segment.adopted();
  }, []);
  useEffect(() => {
    if (publishedRef.current || !canPublish) return;
    const { segment, audio, video, screen, onError } = latest.current;
    const ready = segment.signalConnected() || segment.room.state === ConnectionState.Connected;
    if (!ready) return;
    publishedRef.current = true;
    const participant = segment.room.localParticipant;
    Promise.all([
      participant.setMicrophoneEnabled(!!audio, typeof audio !== "boolean" ? audio : undefined),
      participant.setCameraEnabled(!!video, typeof video !== "boolean" ? video : undefined),
      participant.setScreenShareEnabled(!!screen, typeof screen !== "boolean" ? screen : undefined),
    ]).catch((error: unknown) => {
      onError?.(error instanceof Error ? error : new Error(String(error)));
    });
  }, [canPublish, props.segment]);
  return null;
}

/** `CatchUpInitialPublication` as an element, keyed so it never shifts a caller's children. */
export function catchUpInitialPublication(
  segment: GrantRoom,
  publication: InitialPublication,
): ReactElement {
  return createElement(CatchUpInitialPublication, { key: "initial-publication", segment, ...publication });
}
