import { createSignal, For } from "solid-js";
import { expect, waitFor } from "storybook/test";
import preview from "../../.storybook/preview";
import { ActionButton } from "./action";
import { AgentAvatar, type AgentCue, type AgentKind } from "./agent-avatar";
import { Surface } from "./surface";
import "./agent-avatar.stories.css";

const roles = [
  { agent: "loop", name: "Loop", kind: "proposed", activity: "Proposed a new hypothesis" },
  { agent: "build", name: "Build", kind: "edited", activity: "Edited the pagination boundary" },
  { agent: "review", name: "Review", kind: "reviewed", activity: "Reviewed the patch" },
  { agent: "test", name: "Test", kind: "verified", activity: "Verified 25 regression checks" },
  { agent: "ship", name: "Ship", kind: "applied", activity: "Applied the verified patch to main" },
] as const satisfies readonly { agent: AgentKind; name: string; kind: AgentCue["kind"]; activity: string }[];

const meta = preview.meta({
  title: "Components/Agent avatar",
  component: AgentAvatar,
});

function Gallery() {
  return <div class="catalog-stack">
    <div class="catalog-row"><For each={roles}>{(role) => (
      <AgentAvatar agent={role.agent} size="hero" label={role.name} />
    )}</For></div>
    <Surface bordered>
      <div class="catalog-stack"><For each={roles}>{(role) => (
        <div class="catalog-row catalog-agent-activity">
          <AgentAvatar agent={role.agent} size="row" />
          <span><strong>{role.name}</strong><br />{role.activity}</span>
        </div>
      )}</For></div>
    </Surface>
  </div>;
}

function RoleMotion() {
  return <div class="catalog-row catalog-agent-motion"><For each={roles}>{(role) => {
    const [cue, setCue] = createSignal<AgentCue>();
    let playback = 0;
    return <ActionButton variant="tertiary" onClick={() => setCue({ eventId: String(++playback), kind: role.kind })}>
      <AgentAvatar agent={role.agent} size="inline" cue={cue()} />
      Play {role.name}
    </ActionButton>;
  }}</For></div>;
}

function LiveReceipt() {
  const historical: AgentCue = { eventId: "history", kind: "applied" };
  const receipt: AgentCue = { eventId: "receipt", kind: "applied" };
  const [cue, setCue] = createSignal<AgentCue>(historical);
  return <div class="catalog-stack">
    <AgentAvatar agent="ship" size="row" label="Ship" cue={cue()} />
    <div class="catalog-row">
      <ActionButton variant="secondary" onClick={() => setCue({ eventId: "approval", kind: "reviewed" })}>Receive approval</ActionButton>
      <ActionButton variant="secondary" onClick={() => setCue({ ...receipt })}>Receive apply receipt</ActionButton>
      <ActionButton variant="secondary" onClick={() => setCue({ ...historical })}>Restore history</ActionButton>
      <ActionButton variant="secondary" onClick={() => setCue({ eventId: "new-receipt", kind: "applied" })}>Receive new receipt</ActionButton>
    </div>
  </div>;
}

export const Characters = meta.story({
  render: Gallery,
  play: async ({ canvas, canvasElement }) => {
    for (const role of roles) {
      const image = canvas.getByRole("img", { name: role.name });
      await expect(image.getBoundingClientRect().width).toBe(64);
      await expect(image.querySelector(".ui-agent-avatar-shape")).not.toBeNull();
      const motion = image.getAnimations({ subtree: true });
      await expect(motion).toHaveLength(2);
      for (const animation of motion) {
        await expect(animation.effect?.getTiming().iterations).toBe(Infinity);
        await expect(animation.playState).toBe("running");
      }
      const eyes = image.querySelector(".ui-agent-avatar-eyelids")!;
      const [blink] = eyes.getAnimations();
      const duration = Number(blink.effect!.getTiming().duration);
      const delay = blink.effect!.getTiming().delay!;
      blink.pause();
      try {
        for (const cycle of [1, 2]) {
          blink.currentTime = delay + duration * cycle;
          const open = new DOMMatrix(getComputedStyle(eyes).transform).d;
          blink.currentTime = delay + duration * (cycle + .25);
          await expect(new DOMMatrix(getComputedStyle(eyes).transform).d).toBeLessThan(open / 3);
        }
      } finally {
        blink.play();
      }
    }
    const portraits = canvasElement.querySelectorAll('svg[data-size="row"][aria-hidden="true"]');
    await expect(portraits).toHaveLength(roles.length);
    await expect(portraits[0].getBoundingClientRect().width).toBe(36);
    const fills = [...canvasElement.querySelectorAll('svg[data-size="hero"] .ui-agent-avatar-shape')]
      .map((shape) => getComputedStyle(shape).fill);
    await expect(new Set(fills).size).toBe(roles.length);
  },
});

export const DarkCharacters = meta.story({
  globals: { theme: "dark", viewport: { value: "mobile320", isRotated: false } },
  render: Gallery,
  play: async ({ canvas }) => {
    const image = canvas.getByRole("img", { name: "Loop" });
    await expect(getComputedStyle(image).colorScheme).toBe("dark");
    await expect(image.getBoundingClientRect().width).toBe(44);
    await expect(getComputedStyle(image.querySelector(".ui-agent-avatar-eyes")!).stroke).not.toBe("none");
  },
});

export const RoleGestures = meta.story({ render: RoleMotion });

export const ExplicitPlayback = meta.story({
  tags: ["!dev", "!autodocs"],
  render: RoleMotion,
  play: async ({ canvas, userEvent }) => {
    await userEvent.tab();
    const first = canvas.getByRole("button", { name: "Play Loop" });
    await expect(first).toHaveFocus();
    await expect(first.querySelector("svg")!.getBoundingClientRect().width).toBe(20);
    await userEvent.keyboard("{Enter}");
    await waitFor(() => {
      const body = first.querySelector(".ui-agent-avatar-body")!;
      const style = getComputedStyle(body);
      expect(style.animationName).toBe("ui-agent-avatar-ponder");
      expect(style.animationDuration).toBe("0.96s");
    });
    await expect(first).toHaveFocus();
    const gestures = [["Build", "press"], ["Review", "inspect"], ["Test", "hop"], ["Ship", "deliver"]] as const;
    for (const [name, gesture] of gestures) {
      const button = canvas.getByRole("button", { name: `Play ${name}` });
      await userEvent.click(button);
      await waitFor(() => {
        const body = button.querySelector(".ui-agent-avatar-body")!;
        const style = getComputedStyle(body);
        expect(style.animationName).toBe(`ui-agent-avatar-${gesture}`);
        expect(style.animationDuration).toBe("0.96s");
      });
    }
  },
});

export const ReducedMotion = meta.story({
  tags: ["!dev", "!autodocs"],
  globals: { motion: "reduce" },
  render: RoleMotion,
  play: async ({ canvas, userEvent }) => {
    const button = canvas.getByRole("button", { name: "Play Test" });
    await userEvent.click(button);
    await expect(button.querySelector("svg")!.getAnimations({ subtree: true })).toHaveLength(0);
    await expect(button).toHaveFocus();
  },
});

export const ReceiptCues = meta.story({
  tags: ["!dev", "!autodocs"],
  render: LiveReceipt,
  play: async ({ canvas, userEvent }) => {
    const image = canvas.getByRole("img", { name: "Ship" });
    const durations: string[] = [];
    image.addEventListener("animationstart", (event) => {
      if (event.target instanceof SVGElement && event.target.classList.contains("ui-agent-avatar-body")) {
        durations.push(getComputedStyle(event.target).animationDuration);
      }
    });
    await expect(image.querySelector(".ui-agent-avatar-body")!.getAnimations()).toHaveLength(0);
    await userEvent.click(canvas.getByRole("button", { name: "Receive approval" }));
    await expect(image.querySelector(".ui-agent-avatar-body")!.getAnimations()).toHaveLength(0);
    const receive = canvas.getByRole("button", { name: "Receive apply receipt" });
    await userEvent.click(receive);
    await waitFor(() => expect(durations).toEqual(["0.12s"]));
    await waitFor(() => expect(image.querySelector(".ui-agent-avatar-body")!.getAnimations()).toHaveLength(0));
    await userEvent.click(receive);
    await userEvent.click(canvas.getByRole("button", { name: "Restore history" }));
    await userEvent.click(receive);
    await expect(image.querySelector(".ui-agent-avatar-body")!.getAnimations()).toHaveLength(0);
    await expect(durations).toHaveLength(1);
    await userEvent.click(canvas.getByRole("button", { name: "Receive new receipt" }));
    await waitFor(() => expect(durations).toEqual(["0.12s", "0.12s"]));
  },
});
