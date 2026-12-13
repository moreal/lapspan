import { createEffect, createSignal, Show } from "solid-js";

export type AgentKind = "loop" | "build" | "review" | "test" | "ship";

export type AgentCue = {
  eventId: string;
  kind: "proposed" | "edited" | "reviewed" | "verified" | "applied";
};

export type AgentAvatarProps = {
  agent: AgentKind;
  size: "inline" | "row" | "hero";
  cue?: AgentCue;
  label?: string;
};

const characters = {
  loop: {
    cue: "proposed",
    tilt: -14,
    path: "M50 6C76 6 94 26 94 51C94 78 79 92 62 92C53 92 50 85 41 88C19 96 6 77 6 52C6 27 25 6 50 6Z",
  },
  build: {
    cue: "edited",
    tilt: 11,
    path: "M10 30Q10 12 28 12H58Q68 12 73 22L90 57Q99 87 74 87H28Q10 87 10 69Z",
  },
  review: {
    cue: "reviewed",
    tilt: -12,
    path: "M50 7C66 7 76 29 86 41Q101 57 83 72L66 86Q50 100 34 86L17 72Q-1 57 14 41C24 29 34 7 50 7Z",
  },
  test: {
    cue: "verified",
    tilt: -15,
    path: "M9 43C9 26 22 15 39 20C49 0 81 9 82 34C105 44 94 79 74 79C65 98 36 96 29 79C7 79 0 56 9 43Z",
  },
  ship: {
    cue: "applied",
    tilt: -18,
    path: "M5 54Q5 29 29 23L56 17C79 12 95 33 95 54Q95 83 69 83H32Q5 83 5 54Z",
  },
} satisfies Record<AgentKind, { cue: AgentCue["kind"]; tilt: number; path: string }>;

export function AgentAvatar(props: AgentAvatarProps) {
  const [playback, setPlayback] = createSignal<{ eventId: string; agent: AgentKind }>();
  const seen = new Set<string>();
  if (props.cue?.eventId) seen.add(props.cue.eventId);
  const character = () => characters[props.agent];
  const label = () => props.label?.trim() || undefined;

  createEffect(() => {
    const agent = props.agent;
    const cue = props.cue;
    setPlayback((active) => active?.agent === agent ? active : undefined);
    if (!cue?.eventId || seen.has(cue.eventId)) return;
    seen.add(cue.eventId);
    if (cue.kind !== character().cue || document.hidden || document.documentElement.dataset.motion === "reduce"
      || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    setPlayback({ eventId: cue.eventId, agent });
  });

  function body(eventId?: string) {
    const finish = (event: AnimationEvent) => {
      if (event.target !== event.currentTarget) return;
      setPlayback((active) => active?.eventId === eventId ? undefined : active);
    };
    return <g class="ui-agent-avatar-body" data-playing={eventId ? "true" : undefined}
      onAnimationEnd={finish} on:animationcancel={finish}>
      <g transform={`rotate(${character().tilt} 50 50)`}>
        <path class="ui-agent-avatar-shape" d={character().path} />
        <g class="ui-agent-avatar-eyes">
          <path class="ui-agent-avatar-eyelids" d="M49 37v11M66 37v11" stroke-width="9" stroke-linecap="round" />
        </g>
      </g>
    </g>;
  }

  return <svg class="ui-agent-avatar" viewBox="0 0 100 100" data-agent={props.agent} data-size={props.size}
    role={label() ? "img" : undefined} aria-label={label()} aria-hidden={label() ? undefined : "true"}>
    <g class="ui-agent-avatar-idle">
      <Show when={playback()?.eventId} keyed fallback={body()}>{(eventId) => body(eventId)}</Show>
    </g>
  </svg>;
}
