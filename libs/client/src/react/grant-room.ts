// Direct RoomContext.Provider + connect/publish lifecycle for one grant.
// Mounts children on Commit 1 and runs `GrantRoomConnector` as the first sibling
// so `SignalConnected` is attached and `room.connect()` starts before any child effect.
import { LKFeatureContext, RoomContext, type LiveKitRoomProps } from "@livekit/components-react";
import { createElement, useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import {
  ConnectionState, MediaDeviceFailure, Room, RoomEvent,
  type DisconnectReason, type Participant, type RoomConnectOptions, type RoomOptions,
} from "livekit-client";
import type { LiveKitSessionGrant } from "../livekit-grant";

type ConnectClaim = { url: string; token: string; started: boolean; released: boolean };
const connectClaims = new WeakMap<Room, ConnectClaim>();

export function useOwnedRoom(passedRoom: Room | undefined, options: RoomOptions): Room {
  const ownedRef = useRef<Room | null>(null);
  return passedRoom ?? (ownedRef.current ??= new Room(options));
}

/** False for subscribe-only prejoin (`canPublish === false`) until upgraded via ParticipantPermissionsChanged. */
export function usePublishPermissionReady(room: Room): boolean {
  const [canPublish, setCanPublish] = useState(() => room.localParticipant.permissions?.canPublish !== false);
  useEffect(() => {
    const sync = (): void => setCanPublish(room.localParticipant.permissions?.canPublish !== false);
    sync();
    const onPerm = (_prev: unknown, participant: Participant): void => {
      if (participant === room.localParticipant) sync();
    };
    room.on(RoomEvent.ParticipantPermissionsChanged, onPerm).on(RoomEvent.Connected, sync);
    return () => { room.off(RoomEvent.ParticipantPermissionsChanged, onPerm).off(RoomEvent.Connected, sync); };
  }, [room]);
  return canPublish;
}

export type GrantRoomProviderProps = Pick<
  LiveKitRoomProps,
  "audio" | "video" | "screen" | "onConnected" | "onDisconnected" | "onError" |
  "onMediaDeviceFailure" | "onEncryptionError" | "simulateParticipants" | "featureFlags"
> & {
  room: Room;
  grant: Pick<LiveKitSessionGrant, "livekit_url" | "participant_token"> | null | undefined;
  connect: boolean;
  connectOptions: RoomConnectOptions | undefined;
  canPublish: boolean;
  signalConnectedRef?: { current: boolean };
  children?: ReactNode;
};

function GrantRoomConnector(props: Omit<GrantRoomProviderProps, "featureFlags" | "children">): null {
  const { room, grant, connect, canPublish, simulateParticipants, signalConnectedRef } = props;
  const url = grant?.livekit_url;
  const token = grant?.participant_token;
  const latestRef = useRef(props);
  latestRef.current = props;
  const localSignalRef = useRef(false);
  const signalRef = signalConnectedRef ?? localSignalRef;
  const connectedBySegmentRef = useRef(false);

  const publishTracks = (): void => {
    const { room: r, audio, video, screen, canPublish: allowed, onError } = latestRef.current;
    if (!allowed) return;
    const local = r.localParticipant;
    Promise.all([
      local.setMicrophoneEnabled(!!audio, typeof audio !== "boolean" ? audio : undefined),
      local.setCameraEnabled(!!video, typeof video !== "boolean" ? video : undefined),
      local.setScreenShareEnabled(!!screen, typeof screen !== "boolean" ? screen : undefined),
    ]).catch((error: unknown) => onError?.(error instanceof Error ? error : new Error(String(error))));
  };

  useEffect(() => {
    const onSignal = (): void => { signalRef.current = true; publishTracks(); };
    const onConn = (): void => latestRef.current.onConnected?.();
    const onDisc = (reason?: DisconnectReason): void => { signalRef.current = false; latestRef.current.onDisconnected?.(reason); };
    const onMedia = (err: Error, kind?: MediaDeviceKind): void => latestRef.current.onMediaDeviceFailure?.(MediaDeviceFailure.getFailure(err), kind);
    const onEnc = (err: Error): void => latestRef.current.onEncryptionError?.(err);
    room
      .on(RoomEvent.SignalConnected, onSignal).on(RoomEvent.Connected, onConn)
      .on(RoomEvent.Disconnected, onDisc).on(RoomEvent.MediaDevicesError, onMedia)
      .on(RoomEvent.EncryptionError, onEnc);
    return () => {
      room
        .off(RoomEvent.SignalConnected, onSignal).off(RoomEvent.Connected, onConn)
        .off(RoomEvent.Disconnected, onDisc).off(RoomEvent.MediaDevicesError, onMedia)
        .off(RoomEvent.EncryptionError, onEnc);
    };
  }, [room, signalRef]);

  const prevCanPublishRef = useRef(canPublish);
  useEffect(() => {
    const upgraded = !prevCanPublishRef.current && canPublish;
    prevCanPublishRef.current = canPublish;
    if (upgraded && (signalRef.current || room.state === ConnectionState.Connected)) publishTracks();
  }, [room, canPublish, signalRef]);

  useEffect(() => {
    if (simulateParticipants) {
      void room.simulateParticipants({ participants: { count: simulateParticipants }, publish: { audio: true, useRealTracks: true } });
      return;
    }
    if (!url || !token) return;
    if (!connect) {
      if (connectedBySegmentRef.current) {
        connectedBySegmentRef.current = false;
        connectClaims.delete(room);
        void room.disconnect();
      } else {
        void room.prepareConnection(url, token);
      }
      return;
    }
    const pending = connectClaims.get(room);
    const inherited = pending?.released === true && pending.started;
    const sameGrant = pending?.url === url && pending.token === token;
    if (inherited && !sameGrant && room.state !== ConnectionState.Connected) void room.disconnect();
    const started = inherited || room.state === ConnectionState.Disconnected;
    const claim: ConnectClaim = { url, token, started, released: false };
    connectClaims.set(room, claim);
    if (started) connectedBySegmentRef.current = true;
    let active = true;
    room.connect(url, token, latestRef.current.connectOptions).catch((error: unknown) => {
      if (active) latestRef.current.onError?.(error instanceof Error ? error : new Error(String(error)));
    });
    return () => {
      active = false;
      claim.released = true;
      void Promise.resolve().then(() => {
        if (connectClaims.get(room) !== claim) return;
        connectClaims.delete(room);
        if (claim.started) void room.disconnect();
      });
    };
  }, [room, connect, url, token, simulateParticipants]);

  return null;
}

export function GrantRoomProvider({ featureFlags, children, ...connectorProps }: GrantRoomProviderProps): ReactElement {
  return createElement(
    RoomContext.Provider,
    { value: connectorProps.room },
    createElement(
      LKFeatureContext.Provider,
      { value: featureFlags },
      createElement(GrantRoomConnector, { key: "grant-room-connector", ...connectorProps }),
      children,
    ),
  );
}
