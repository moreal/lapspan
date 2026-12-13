import { createSignal } from "solid-js";
import { expect, fn } from "storybook/test";
import preview from "../../.storybook/preview";
import { PaginationControls } from "./pagination-controls";

const meta = preview.meta({ title: "Components/Pagination controls" });

export const CursorBoundaries = meta.story({
  render: () => {
    const middle = { token: "second-page" };
    const last = { token: "last-page" };
    const [cursor, setCursor] = createSignal<typeof middle>();
    return <form aria-label="Search results" onSubmit={(event) => event.preventDefault()}>
      <p role="status">{cursor()?.token ?? "first-page"}</p>
      <div class="issue-list-actions">
        <PaginationControls after={cursor()} nextCursor={!cursor() ? middle : cursor() === middle ? last : null}
          nextLabel="Next rates" onPageChange={setCursor} />
      </div>
    </form>;
  },
  play: async ({ canvas, userEvent }) => {
    await expect(canvas.queryByRole("button", { name: "First page" })).toBeNull();
    const next = canvas.getByRole("button", { name: "Next rates" });
    await expect(next).toHaveAttribute("type", "button");
    await userEvent.tab();
    await expect(next).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect(canvas.getByRole("status")).toHaveTextContent("second-page");
    await expect(next).toHaveFocus();
    await userEvent.keyboard(" ");
    await expect(canvas.getByRole("status")).toHaveTextContent("last-page");
    await expect(canvas.queryByRole("button", { name: "Next rates" })).toBeNull();
    const first = canvas.getByRole("button", { name: "First page" });
    first.focus();
    await userEvent.keyboard("{Enter}");
    await expect(canvas.getByRole("status")).toHaveTextContent("first-page");
    await expect(canvas.queryByRole("button", { name: "First page" })).toBeNull();
    await expect(canvas.getByRole("button", { name: "Next rates" })).toBeVisible();
  },
});

const disabledChange = fn();
const busyChange = fn();

export const DisabledAndBusy = meta.story({
  render: () => <>
    <div class="issue-list-actions">
      <PaginationControls nextCursor="cursor" nextLabel="Next projects" disabled onPageChange={disabledChange} />
    </div>
    <div class="issue-list-actions">
      <PaginationControls after="current" nextCursor="cursor" nextLabel="Older tasks" busy onPageChange={busyChange} />
    </div>
  </>,
  play: async ({ canvas, userEvent }) => {
    const disabled = canvas.getByRole("button", { name: "Next projects" });
    await expect(disabled).toBeDisabled();
    await userEvent.click(disabled);
    await expect(disabledChange).not.toHaveBeenCalled();
    const first = canvas.getByRole("button", { name: "First page" });
    const next = canvas.getByRole("button", { name: "Older tasks" });
    for (const action of [first, next]) {
      await expect(action).toHaveAttribute("aria-busy", "true");
      await expect(action).toHaveAttribute("aria-disabled", "true");
      await userEvent.click(action);
      action.focus();
      await userEvent.keyboard("{Enter}");
      await expect(action).toHaveFocus();
    }
    await expect(busyChange).not.toHaveBeenCalled();
  },
});

const mobileChange = fn();

export const MobileTargets = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false } },
  render: () => <div class="issue-list-actions">
    <PaginationControls after="page-2" nextCursor="page-3" nextLabel="Older notifications" nextVariant="secondary"
      nextFirst onPageChange={mobileChange} />
  </div>,
  play: async ({ canvas, userEvent }) => {
    const [next, first] = canvas.getAllByRole("button");
    await expect(next).toHaveAccessibleName("Older notifications");
    await expect(first).toHaveAccessibleName("First page");
    for (const action of [next, first]) {
      const target = action.getBoundingClientRect();
      await expect(target.height).toBeGreaterThanOrEqual(44);
      await expect(target.right).toBeLessThanOrEqual(320);
    }
    await userEvent.click(next);
    await userEvent.click(first);
    await expect(mobileChange).toHaveBeenNthCalledWith(1, "page-3");
    await expect(mobileChange).toHaveBeenNthCalledWith(2, undefined);
  },
});
