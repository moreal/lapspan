import { expect, fn, screen, waitFor } from "storybook/test";
import preview from "../../.storybook/preview";
import type { CentralClient, Device } from "../central-api";
import { RuntimeProjects } from "../central-devices";
import { DeviceRevocation } from "../device-revocation";
import { catalogDevice } from "../fixtures/catalog";
import { ExecutorStatus } from "../project-executor-status";
import { ActionLink } from "../ui";
import { DeviceWorkerScreen } from "./device-worker-screen";

const repeatedWorkerDevice = {
  ...catalogDevice,
  id: "device-build-host-with-an-intentionally-long-identity-that-must-wrap-without-expanding-the-page",
  status: "disconnected",
  activeSlots: 0,
  availableSlots: 4,
  workers: [{
    ...catalogDevice.workers[0],
    id: "worker-01",
    status: "stale",
    active: false,
    profileCapabilities: { tests: ["sandbox", "coverage-with-a-long-capability-name"] },
  }],
} satisfies Device;

const devices = [catalogDevice, repeatedWorkerDevice] satisfies readonly Device[];
const grantManager = {
  revokeDevice: async () => undefined,
} satisfies Pick<CentralClient, "revokeDevice">;
const busyGrantManager = {
  revokeDevice: async () => new Promise<never>(() => undefined),
} satisfies Pick<CentralClient, "revokeDevice">;

const meta = preview.meta({ title: "Screens/Devices and workers" });

const renderPopulated = () => <DeviceWorkerScreen devices={devices}
  registrationAction={<ActionLink variant="primary" href="#register">Register Device</ActionLink>}
  workerActions={<ActionLink variant="tertiary" href="#configure">Configure review workers</ActionLink>}
  deviceHref={(deviceId) => `#device-${deviceId}`}
  workerHref={(deviceId, workerId) => `#worker-${deviceId}-${workerId}`}
  deviceActions={(device) => <a href={`#configure-${device.id}`}>Configure</a>} />;

export const PopulatedRepeatedWorkerIds = meta.story({
  render: renderPopulated,
  play: async ({ canvasElement }) => {
    const keys = [...canvasElement.querySelectorAll<HTMLElement>("[data-worker-key]")]
      .map((row) => row.dataset.workerKey);
    await expect(keys).toEqual([
      "device-studio-mac-mini:worker-01",
      "device-studio-mac-mini:worker-02",
      `${repeatedWorkerDevice.id}:worker-01`,
    ]);
  },
});

export const Loading = meta.story({
  render: () => <DeviceWorkerScreen devices={[]} state={{ kind: "loading", label: "Loading Devices and workers…" }} />,
});

export const Empty = meta.story({
  render: () => <DeviceWorkerScreen devices={[]} state={{ kind: "empty", label: "No Devices registered for this project" }}
    registrationAction={<ActionLink variant="primary" href="#register">Register Device</ActionLink>} />,
});

export const Error = meta.story({
  render: () => <DeviceWorkerScreen devices={[]} state={{ kind: "error", label: "Central could not load the runtime inventory." }} />,
});

export const Mobile320Long = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false } },
  render: renderPopulated,
});

export const Desktop1440DarkReducedMotion = meta.story({
  globals: { viewport: { value: "desktop1440", isRotated: false }, theme: "dark", motion: "reduce" },
  render: renderPopulated,
});

export const ProjectExecutorStates = meta.story({
  render: () => <div class="catalog-grid">
    <ExecutorStatus presence={{ state: "unconfigured", lastPollAtMs: null }} unavailable={false} />
    <ExecutorStatus presence={{ state: "awaiting_connection", lastPollAtMs: null }} unavailable={false} />
    <ExecutorStatus presence={{ state: "online", lastPollAtMs: 1_796_449_200_000,
      modelCheck: { outcome: "passed", checkedAtMs: 1_796_449_180_000 } }} unavailable={false} showLastPoll showModelCheck />
    <ExecutorStatus presence={{ state: "stale", lastPollAtMs: 1_796_448_000_000,
      modelCheck: { outcome: "failed", reason: "access_denied", checkedAtMs: 1_796_448_000_000 } }} unavailable showLastPoll showModelCheck />
  </div>,
});

export const RevocationDialogKeyboard = meta.story({
  render: () => <DeviceRevocation device={catalogDevice} grantManager={grantManager}
    onRevoked={fn()} onGrantChanged={fn()} />,
  play: async ({ canvas, userEvent }) => {
    const trigger = canvas.getByRole("button", { name: `Revoke ${catalogDevice.id}` });
    await userEvent.click(trigger);
    const name = `Revoke ${catalogDevice.id}`;
    const dialog = screen.getByRole("dialog", { name });
    await waitFor(() => expect(dialog).toBeVisible());
    await userEvent.keyboard("{Escape}");
    await expect(screen.queryByRole("dialog", { name, hidden: true })).not.toBeNull();
    await waitFor(() => expect(screen.queryByRole("dialog", { name, hidden: true })).toBeNull());
    await expect(trigger).toHaveFocus();
    await expect(trigger.closest('[aria-hidden="true"]')).toBeNull();
  },
});

export const RevocationBusyLocksDialog = meta.story({
  render: () => <DeviceRevocation device={catalogDevice} grantManager={busyGrantManager}
    onRevoked={fn()} onGrantChanged={fn()} />,
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: `Revoke ${catalogDevice.id}` }));
    const dialog = screen.getByRole("dialog", { name: `Revoke ${catalogDevice.id}` });
    await waitFor(() => expect(dialog).toBeVisible());
    const revoke = screen.getByRole("button", { name: "Revoke Device" });
    await userEvent.click(revoke);
    await expect(revoke).toHaveAttribute("aria-busy", "true");
    await userEvent.keyboard("{Escape}");
    await expect(dialog).toHaveAttribute("data-expanded");
    await expect(dialog).toBeVisible();
  },
});

export const LocalEnrollment = meta.story({
  render: () => <DeviceWorkerScreen localDeviceId="local-host" devices={[
    { ...catalogDevice, id: "local-host", status: "disconnected", workers: [], activeSlots: 0, availableSlots: 0 },
    catalogDevice,
  ]} />,
  play: async ({ canvas }) => {
    await expect(canvas.getByText("Local")).toBeVisible();
    await expect(canvas.getByText("Enrolled")).toBeVisible();
    await expect(canvas.getByText("No online workers")).toBeVisible();
    await expect(canvas.getByText("Local").closest("tr")).toHaveTextContent("local-host");
  },
});

export const LocalBeforeFirstProject = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false } },
  render: () => <RuntimeProjects load={async () => []} localDevice={{ id: repeatedWorkerDevice.id, status: "enrolled" }}
    projects={[]} onPageChange={fn()} onFollow={fn()} />,
  play: async ({ canvas }) => {
    await expect(canvas.getByText("Local Device")).toBeVisible();
    await expect(canvas.getByText("Enrolled")).toBeVisible();
    await expect(canvas.getByText("No projects yet.")).toBeVisible();
    await expect(canvas.queryByText("Online")).toBeNull();
  },
});

export const RevokedLocalDevice = meta.story({
  render: () => <RuntimeProjects load={async () => []} localDevice={{ id: "local-host", status: "revoked" }}
    projects={[{ id: "studio", name: "Studio" }]} onPageChange={fn()} onFollow={fn()} />,
  play: async ({ canvas, userEvent }) => {
    await expect(canvas.getByText("Revoked")).toBeVisible();
    await expect(canvas.getByRole("link", { name: "Studio" })).toHaveAttribute("href", "/workspace/studio/-/devices");
    await userEvent.click(canvas.getByRole("button", { name: "Set up Studio" }));
    await expect(screen.getByRole("menuitem", { name: "Register Device" })).toBeVisible();
  },
});

const projects = [
  { id: "studio", name: "Studio", executor: "online", enrolledDevices: 2, onlineWorkers: 4 },
  { id: "docs", name: "Documentation and internationalization tooling", executor: "unconfigured", enrolledDevices: 1, onlineWorkers: 0 },
] as const;
const renderProjects = () => <RuntimeProjects load={async () => [...projects]} projects={[...projects]}
  localDevice={{ id: "local-host", status: "enrolled" }} onPageChange={fn()} onFollow={fn()} />;

export const ProjectConnections = meta.story({
  render: renderProjects,
  play: async ({ canvas, userEvent }) => {
    await expect(await canvas.findByText("Connected")).toBeVisible();
    await expect(canvas.getByText("Not configured")).toBeVisible();
    await expect(canvas.queryByRole("link", { name: "Connect project executor" })).toBeNull();
    const setup = canvas.getByRole("button", { name: "Set up Studio" });
    setup.focus();
    await userEvent.keyboard("{Enter}");
    await expect(screen.getByRole("menuitem", { name: "Register another Device" })).toHaveAttribute("href", "/workspace/studio/-/devices/register");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(setup).toHaveFocus());
    await expect(setup).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(setup);
    await userEvent.click(canvas.getByRole("button", { name: /Set up Documentation/ }));
    await expect(setup).toHaveAttribute("aria-expanded", "false");
    await expect(screen.getByRole("menuitem", { name: "Configure review workers" })).toHaveAttribute("href", "/workspace/docs/-/devices/review-workers");
  },
});

export const CompactConnections = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false }, theme: "dark" },
  render: renderProjects,
  play: async ({ canvas, userEvent }) => {
    const trigger = canvas.getByRole("button", { name: /Set up Documentation/ });
    const row = trigger.closest("li")!;
    const height = row.getBoundingClientRect().height;
    await userEvent.click(trigger);
    const menu = await screen.findByRole("menu");
    await expect(row.contains(menu)).toBe(false);
    await expect(row.getBoundingClientRect().height).toBe(height);
    await waitFor(() => {
      const box = menu.getBoundingClientRect();
      const anchor = trigger.getBoundingClientRect();
      expect(Math.min(Math.abs(box.top - anchor.bottom), Math.abs(box.bottom - anchor.top))).toBeLessThan(12);
      expect(box.left).toBeGreaterThanOrEqual(0);
      expect(box.right).toBeLessThanOrEqual(window.innerWidth);
    });
    await expect(screen.getByRole("menuitem", { name: "Connect project executor" })).toHaveAttribute("href", "/workspace/docs/-/devices/executor");
    await expect(document.body.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  },
});
