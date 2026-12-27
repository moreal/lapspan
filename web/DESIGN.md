# Lapspan operator console design system

The primary user is a repository maintainer who defines an issue, confirms its requirements, and decides what to do with the review findings. The maintainer also inspects sessions and workers when a run needs investigation. This persona comes from the project requirements and the existing workflows.

Keep **New issue** within reach across the workspace. Put run progress before the report in reading order, and put findings before usage metrics. Keep the issue, sessions, and evidence linked so the maintainer can follow a finding back to the work that produced it. The issue list supports text search and a status filter. Issue detail gives the description and requirements their own section alongside status, run count, and run actions.

## Foundations

The system follows the two-layer token model from [SEED](https://seed-design.io/foundations/design-token). `src/design-tokens.css` defines finite value scales. `src/theme.css` maps those scales to product roles. Components and pages use product roles. New code must not use raw colors, arbitrary spacing, or legacy aliases.

The component contracts use the hierarchy rules in [SEED Action Button](https://seed-design.io/components/action-button) and [Vercel Geist](https://vercel.com/geist/introduction). Emil Kowalski's design-engineering rules govern touch, keyboard, motion, and layout stability.

### Color roles

Warm neutrals define the canvas, work surfaces and navigation. Violet marks primary actions, selected items and focus. The source of truth for both light and dark colors is `src/theme.css`. The browser follows the system preference unless a preview selects a specific theme. See Foundations in Storybook for the resolved palette.

Use status colors only for status. Pair every color with a text label. Waiting uses amber, active uses blue, success uses green, danger uses red, and cancelled uses neutral. Display both `error` and `failed` as **Failed**.

### Typography roles

Use the system font stack. Use monospace only for code, commands, paths, hashes, and short identifiers. Use tabular numerals for values that change or align in a column.

| Role | Tokens | Use |
| --- | --- | --- |
| Screen title | `--type-screen-title-*` | One page title |
| Section title | `--type-section-title-*` | A card or a major region heading |
| Body | `--type-body-*` | Prose, forms, and tables |
| Label | `--type-label-*` | Controls, navigation, and compact names |
| Metadata | `--type-meta-*` | Timestamps, IDs, and supporting context |

Use the regular, medium, semibold and bold weight tokens. Use the screen title and body roles for sizing. The input font remains 16 px on coarse pointers.

### Spacing, radius, and density

Use `--scale-space-*` for every gap and padding. Use 12 px for the default component gap, 16 px for the mobile gutter, 24 px for grouped content, and 24 px for desktop page gutters. Use the component radius tokens for controls, surfaces and overlays.

The operator console uses a middle-density dashboard by default. Collection and evidence views may use high density. Forms and settings use low density.

| Density | Content width | Use |
| --- | --- | --- |
| Low | 720 px | Forms, authentication, and focused setup |
| Middle | 1040 px | Issue detail and ordinary management views |
| High | Fluid, at least 1040 px | Tables, boards, diffs, sessions, and runtime inventory |

The desktop workspace may expand to 1440 px. Reading prose stays near 65 characters. The sidebar appears from 768 px and collapses into the workspace header below that width.

### Component contracts

`src/ui/action.tsx` owns button and button-link hierarchy. Use `primary` for the one main action in a region, `secondary` for supporting actions, `tertiary` for low-emphasis actions, and `danger` for destructive confirmation. Use `busy` for in-flight work and `disabled` only when the action is unavailable. Controls use a 32 px minimum on desktop and 44 px on coarse pointers or narrow screens.

`src/ui/badge.tsx` owns compact status and category labels. Badge tones are `neutral`, `waiting`, `info`, `success`, and `danger`. The visible label carries the meaning. Color only helps scanning.

Use the lowest surface elevation that communicates grouping. Use spacing and headings before adding another card. Do not nest equally styled cards. Keep dialogs and menus on a floating surface and keep ordinary work on a resting surface.

Use `ActionMenu` for a button that offers a choice of links or commands.
Supply its label, an accessible name that identifies the row, and the items.
The component owns the trigger, chevron, portal, viewport collision handling
and keyboard navigation. Opening it must leave the trigger and neighboring
rows in place. Check the compact viewport, Escape, outside click, and return
focus after navigation. Reserve inline disclosures for extra content that
belongs in the reading order, such as a tool call's input and output.


### Choose by interaction

| User task | Component | Contract |
| --- | --- | --- |
| Choose an action from a row | `ActionMenu` | Pass links or commands. The menu floats beside the trigger. |
| Confirm a consequential action | `ConfirmationDialog` | Supply a title, description and action. Cancel receives initial focus. The component snapshots form values, blocks duplicate submission and keeps failures available for retry. |
| Enter or select data | `FormField.Input`, `.TextArea`, `.Select`, `.Checkbox` | Provide a label. The field links the control to any description and error. Hidden submission values may use native hidden inputs. |
| Fit a named control into a toolbar | `FormField.InlineInput`, `.InlineSelect`, `.Picker` | Supply an accessible label. Picker submits a stable ID and displays the human-readable choice. |
| Follow a URL | `RouteTabs` | Provide the current route ID and a link builder. Modified clicks keep browser behavior. |
| Change a visible panel | `PanelTabs` | Provide panel IDs and selection. Compact mode handles arrow keys and panel references. Wide mode keeps all regions visible. |
| Filter in place | `SegmentedFilter` | One selected value drives the pressed state of the whole group. |
| Move through cursor pages | `PaginationControls` | Pass current and next cursors, a label, loading state and a callback that retains filters. |

Use the existing `Field` family for controlled Kobalte text fields. Keep the
Kobalte import inside `src/ui`. Register shared CSS in `src/styles.css` under
the design-system layer so module import order cannot change precedence.
Run `yarn check:ui` in `web` for the composition boundaries and TypeScript
contracts. The app and catalog builds run the same check. Extend the shared
component and its interaction stories when a new use case needs a variation.

### Interaction states

Every interactive control defines enabled, pressed, selected, busy, disabled, focus-visible, and error behavior when those states apply. Pressed feedback starts on pointer down. Hover styles require both `(hover: hover)` and `(pointer: fine)`. Reduced-motion users receive color feedback without movement.

Use `transform` and `opacity` for motion. Keep frequent product interactions at 120 ms or remove their motion. Use the 180 ms token for occasional entry and exit. Do not use `transition: all`.

The sidebar separates **All projects** from **Projects**. The selected project
lists Issues, Agent tasks, Research and Runtime. Narrow screens repeat those
sections as tabs above the page. See `ia/INFORMATION-ARCHITECTURE.md` for the
structure and the words used for tasks and attempts.

## Table pattern

1. Use the page title to identify the collection. A compact adjacent count refers to the rows currently shown. Place active relation filters and the link back to the full collection immediately before the table.
2. Use a native table with accessible naming, `thead`, `tbody`, scoped column headers, and the primary record cell marked as `th scope="row"`. Link the primary cell when it has a destination. Place explicit related links and buttons in their own cells or a stable actions cell. Keep text selectable and the row free of synthetic click handling.
3. Start at 44 px per row with 12–16 px inline cell padding. Use a tinted column header and horizontal rules. Left-align text and right-align counts. Keep status labels and compact actions intact. Let long IDs wrap at arbitrary boundaries and preserve their full values for selection and copying. Preview long prose in the table with a bounded line count where the linked detail provides the full text.
4. Highlight the selected row when its detail is open. Keep the focused link visibly outlined and mark the current destination with `aria-current` when appropriate. Put detail below the table in an independently headed section. Keep runtime metadata in a definition list, Nix source and evidence in code blocks, and session messages in chronological order. Use Shiki token coloring in dark code blocks with a plain-text fallback while grammars load.

| View | Columns in reading order | Destinations |
| --- | --- | --- |
| Issues | Issue, Latest status, Runs, Actions | Issue opens the dedicated detail page. Run count opens issue-scoped Run history. Actions open the latest run or start a follow-up for that issue. |
| Run history | Run, Review prompt, Revision, Status | Run opens progress, report and evidence. The run links to its issue history and sessions. |
| Devices | Device, Observed workers, Latest run | Worker count opens Workers scoped to the device. Latest run opens run detail. |
| Workers | Worker, Device, Profile, Latest attempt, Latest run | Worker sessions carry both device and worker IDs. Device, profile and run cells link to their records. |
| Profiles | Profile, Role, Skills, Tools, Nix environment | Profile opens its runtime, definition and environment details. Detail links to matching workers and sessions and exposes the flake, lock file and closure through disclosures. |
| Sessions | Session, Stage, Profile, Worker, Messages, Run | Session opens the recorded conversation. Profile, worker and run cells link to their records. A worker link carries its device ID. |

Keep the API order unless the interface explicitly offers a different sort. Run history is newest first. A known zero uses `0`, missing related values use `—`, and a message count that cannot be determined reads `Unavailable`.

## Navigation and feedback

- Use shareable paths for pages and record details, such as `/issues`, `/issues/:id`, `/agents`, and `/runs/:id/sessions/:sessionId`. Use query parameters for collection filters. Legacy links to the root with query parameters still open their original destination. Keep the context visible while drilled into a collection. Follow-up keeps the origin issue visible in the form. Direct URLs, reload and browser Back should recover the selected record and filters.
- Use ordinary anchors for navigation and native buttons for actions. Tab through visible controls in DOM order. Keep row and column headings available to screen readers. On intentional in-page detail navigation, focus the ready detail heading with `tabindex="-1"`. When leaving that detail in place, restore focus to its trigger when available. Background updates retain focus and scroll position. Prefer stable row identities, using the device and worker IDs together for worker records.
- On small screens, place navigation groups in two columns and let filters wrap. Scroll wide tables inside a region named by their heading and keep the page itself within the viewport. Make an overflowing region keyboard-focusable so tables without links can still scroll. Tabbed controls should scroll into view with their focus rings intact. Give touch controls a 44 px by 44 px hit area and keep form inputs at 16 px. Let detail text wrap and scroll code blocks independently.
- Keep the heading and column headers during initial loading, with a reserved table body and a polite “Loading records…” message. Empty collections use a single full-width row such as “No runs yet.” Filtered empties use “No matching runs” and a visible route back to the full collection. Show the initial load error in the table area. If a refresh fails after a successful load, keep the last known rows visible and show the error above them. Announce changes once and leave silent refreshes out of the live region.
- Distinguish a loading conversation, a missing session and a session with no recorded messages. A saved empty conversation has zero messages. Keep status and error feedback visible in place. Use immediate updates, with pointer-only hover enhancements and no motion required to understand a state change.

## Verification

- Inspect all six tables at desktop width and at a 320 px viewport. Check long prompts, IDs, Nix paths and transcripts. Horizontal scroll should stay inside tables and code blocks.
- Follow Issue → Run history → Run → Session → Worker → Device, and Profile → Workers or Sessions. Open those links directly, reload, and use Back through the same path. Check that two devices with the same worker ID lead to their own sessions.
- Use only Tab, Shift+Tab, Enter and native scroll keys to traverse navigation, filters, row links, detail and disclosures. Verify visible focus, row and column header associations, and current-page announcement.
- Exercise a slow load, a request failure, a filtered empty list and a background refresh. Confirm that rows and focus survive refresh and that status remains readable in grayscale. Check the difference between zero messages and an unavailable count.
