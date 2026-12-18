import {
  createElement,
  useEffect,
  useRef,
  type CSSProperties,
  type ReactNode,
} from "react";
import type { AnimaSessionGrant } from "../../../http-client/src/generated/correlated-audio.ts";
import type { CorrelatedMouthFrame } from "../../../browser/src/correlated-audio.ts";
import type { AvatarVideoFit } from "./avatar-video-surface";
import type { BehaviorSnapshot } from "./behavior-snapshot";
import type { TurnState } from "./grace-window";

const PLAYER_CHANNEL = "avatar-player";
const STAGE_FRAME = { left: 0, top: 0.04, width: 1, height: 0.96, stage: "own" } as const;

export type AnimaConversationState = "idle" | "listening" | "thinking";

export type AnimaPostTarget = Readonly<{
  postMessage(message: unknown, targetOrigin: string): void;
}>;

function turnToConversationState(turn: TurnState | undefined): AnimaConversationState | null {
  switch (turn) {
    case "listening":
    case "thinking":
      return turn;
    case "quiet":
      return "idle";
    default:
      return null;
  }
}

/**
 * Pure protocol controller driving an Anima `/talk/engine/` iframe from live RTA call signals:
 * - paired `rta.mouth.v1` frames (`SPEECH_STARTED` / 5-channel `mouth` / `SPEECH_ENDED` / `interrupt`),
 * - conversation state (`listening` / `thinking` / `idle`) for both rig posture and video-body clips,
 * - directive action clips (`body-clip` by stable clip id) for Anima video bodies.
 */
export class AnimaPlayerBridge {
  #target: AnimaPostTarget | null = null;
  #origin = "*";
  #characterId: string | undefined;
  #ready = false;
  #activeUtteranceId: string | null = null;
  #lastState: AnimaConversationState | null = null;
  #pendingState: AnimaConversationState | null = null;
  #lastClipId: string | null = null;

  configure(target: AnimaPostTarget | null, origin: string, characterId: string | undefined): void {
    this.#target = target;
    this.#origin = origin;
    this.#characterId = characterId;
  }

  #post(command: Record<string, unknown>): void {
    if (!this.#target) return;
    this.#target.postMessage(
      {
        channel: PLAYER_CHANNEL,
        ...(this.#characterId ? { character: this.#characterId } : {}),
        ...command,
      },
      this.#origin,
    );
  }

  markReady(): void {
    if (this.#ready) return;
    this.#ready = true;
    this.#post({ type: "theme", theme: "transparent" });
    this.#post({ type: "frame", frame: STAGE_FRAME });
    this.#post({ type: "presence", mode: "expressive" });
    this.#post({ type: "follow", enabled: true });
    if (this.#pendingState !== null) {
      const state = this.#pendingState;
      this.#pendingState = null;
      this.pushState(state);
    }
  }

  hello(): void {
    if (this.#ready) return;
    this.#post({ type: "hello" });
  }

  reset(): void {
    this.#ready = false;
    this.#activeUtteranceId = null;
    this.#lastState = null;
    this.#pendingState = null;
    this.#lastClipId = null;
  }

  pushState(state: AnimaConversationState): void {
    if (!this.#ready) {
      this.#pendingState = state;
      return;
    }
    // Never cut off an active utterance with an out-of-band idle frame; flush it once speech ends.
    if (state === "idle" && this.#activeUtteranceId !== null) {
      this.#pendingState = "idle";
      return;
    }
    this.#pendingState = null;
    if (this.#lastState === state) return;
    this.#lastState = state;
    this.#post({ type: "state", state });
  }

  playBodyClip(clipId: string | null): void {
    const normalized = clipId?.trim() ?? "";
    if (!normalized || normalized === "primary") {
      this.#lastClipId = null;
      return;
    }
    if (!this.#ready || this.#lastClipId === normalized) return;
    this.#lastClipId = normalized;
    this.#post({ type: "body-clip", id: normalized });
  }

  pushBehavior(behavior: BehaviorSnapshot | null, turn?: TurnState): void {
    let state: AnimaConversationState | null = null;
    if (behavior !== null) {
      if (behavior.state === "listening" || behavior.state === "thinking" || behavior.state === "idle") {
        state = behavior.state;
      } else {
        state = turnToConversationState(turn);
      }
    } else {
      state = turnToConversationState(turn);
    }
    if (state !== null) this.pushState(state);

    if (behavior === null) {
      this.playBodyClip(null);
      return;
    }
    const isActionClip =
      behavior.trigger === "directive" ||
      (behavior.trigger === null &&
        behavior.state !== "idle" &&
        behavior.state !== "listening" &&
        behavior.state !== "thinking");
    if (isActionClip && behavior.clipId && behavior.clipId !== "primary") {
      this.playBodyClip(behavior.clipId);
    } else if (behavior.clipId === null || behavior.clipId === "primary") {
      this.playBodyClip(null);
    }
  }

  pushMouth(frame: CorrelatedMouthFrame): void {
    if (!this.#ready) return;
    if (!frame.speaking) {
      if (this.#activeUtteranceId !== null) {
        const endingId = this.#activeUtteranceId;
        this.#activeUtteranceId = null;
        this.#post({
          type: "mouth",
          utteranceId: endingId,
          elapsedMs: frame.elapsedMs,
          value: 0,
          jaw: 0,
          spread: 0,
          tuck: 0,
          press: 0,
          contour: true,
        });
        this.#post({ type: "SPEECH_ENDED", utteranceId: endingId });
        if (this.#pendingState !== null) {
          const pending = this.#pendingState;
          this.#pendingState = null;
          this.pushState(pending);
        }
      }
      return;
    }
    if (this.#activeUtteranceId !== frame.utteranceId) {
      if (this.#activeUtteranceId !== null) {
        this.#post({ type: "SPEECH_ENDED", utteranceId: this.#activeUtteranceId });
      }
      this.#activeUtteranceId = frame.utteranceId;
      this.#lastState = null;
      this.#post({
        type: "SPEECH_STARTED",
        utteranceId: frame.utteranceId,
        durationMs: null,
        segmentIndex: 0,
        segmentCount: 1,
        cues: [],
      });
    }
    this.#post({
      type: "mouth",
      utteranceId: frame.utteranceId,
      elapsedMs: frame.elapsedMs,
      value: frame.open,
      jaw: frame.jaw,
      spread: frame.spread,
      tuck: frame.tuck,
      press: frame.press,
      contour: true,
    });
  }

  interrupt(): void {
    if (!this.#ready) return;
    if (this.#activeUtteranceId !== null) {
      const endingId = this.#activeUtteranceId;
      this.#activeUtteranceId = null;
      this.#post({ type: "SPEECH_ENDED", utteranceId: endingId });
    }
    this.#lastState = null;
    this.#pendingState = null;
    this.#lastClipId = null;
    this.#post({ type: "interrupt" });
  }
}

export type AnimaAvatarSurfaceProps = {
  anima: AnimaSessionGrant;
  bridge: AnimaPlayerBridge;
  poster?: string | null;
  fit?: AvatarVideoFit;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
};

const CONTAINER_BASE: CSSProperties = {
  position: "relative",
  width: "100%",
  height: "100%",
  overflow: "hidden",
};

const LAYER_FILL: CSSProperties = {
  position: "absolute",
  inset: 0,
  width: "100%",
  height: "100%",
  border: "none",
  background: "transparent",
};

const OVERLAY_LAYER: CSSProperties = {
  position: "absolute",
  inset: 0,
  zIndex: 1,
  pointerEvents: "none",
};

function resolveTargetOrigin(url: string): string {
  if (typeof window === "undefined") return "*";
  try {
    return new URL(url, window.location.origin).origin;
  } catch {
    return window.location.origin;
  }
}

function isAnimaReadyMessage(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    "channel" in data &&
    data.channel === PLAYER_CHANNEL &&
    "type" in data &&
    data.type === "ready"
  );
}

/**
 * Built-in Anima surface mounted automatically by `<AvatarCall>` when a session grant carries `anima`.
 * Hosts the player iframe cleanly over the optional portrait floor and bridges `rta.mouth.v1` frames.
 */
export function AnimaAvatarSurface(props: AnimaAvatarSurfaceProps): ReactNode {
  const { anima, bridge, poster, fit = "cover", className, style, children } = props;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const posterRef = useRef<HTMLImageElement | null>(null);

  const targetOrigin = resolveTargetOrigin(anima.player_url);

  useEffect(() => {
    bridge.reset();
    if (containerRef.current) containerRef.current.dataset.animaReady = "false";
    if (iframeRef.current) iframeRef.current.style.opacity = "0";
    if (posterRef.current) posterRef.current.style.display = "";
    bridge.configure(iframeRef.current?.contentWindow ?? null, targetOrigin, anima.character_id);
    return () => {
      bridge.configure(null, "*", undefined);
      bridge.reset();
    };
  }, [anima.player_url, anima.character_id, bridge, targetOrigin]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    let raf1 = 0;
    let raf2 = 0;
    const onMessage = (event: MessageEvent<unknown>): void => {
      if (event.origin !== targetOrigin) return;
      if (event.source !== iframeRef.current?.contentWindow) return;
      if (!isAnimaReadyMessage(event.data)) return;
      bridge.configure(iframeRef.current?.contentWindow ?? null, targetOrigin, anima.character_id);
      bridge.markReady();
      if (containerRef.current) containerRef.current.dataset.animaReady = "true";
      if (iframeRef.current) iframeRef.current.style.opacity = "1";
      raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          if (posterRef.current) posterRef.current.style.display = "none";
        });
      });
    };
    window.addEventListener("message", onMessage);
    const ping = window.setTimeout(() => {
      bridge.configure(iframeRef.current?.contentWindow ?? null, targetOrigin, anima.character_id);
      bridge.hello();
    }, 300);
    return () => {
      window.removeEventListener("message", onMessage);
      window.clearTimeout(ping);
      if (raf1) window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
    };
  }, [anima.character_id, bridge, targetOrigin]);

  return createElement(
    "div",
    {
      ref: containerRef,
      className,
      style: { ...CONTAINER_BASE, ...style },
      "data-testid": "anima-avatar-surface",
      "data-anima-ready": "false",
    },
    poster
      ? createElement("img", {
          key: "poster",
          ref: posterRef,
          src: poster,
          alt: "",
          style: { ...LAYER_FILL, objectFit: fit },
        })
      : null,
    createElement("iframe", {
      key: "player",
      ref: iframeRef,
      src: anima.player_url,
      title: "Anima avatar",
      allow: "autoplay",
      onLoad: () => {
        bridge.configure(iframeRef.current?.contentWindow ?? null, targetOrigin, anima.character_id);
        bridge.hello();
      },
      style: { ...LAYER_FILL, opacity: 0 },
    }),
    children ? createElement("div", { key: "overlay", style: OVERLAY_LAYER }, children) : null,
  );
}
