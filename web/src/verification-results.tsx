import { For, Index, Show } from "solid-js";
import { Dynamic } from "solid-js/web";
import { isVerificationStatus, type VerificationReport, type VerificationStatus } from "./api";
import { StatusLabel } from "./data-table";

const verificationLabels = {
  running: { phase: "delegated", label: "Running" },
  passed: { phase: "completed", label: "Passed" },
  failed: { phase: "failed", label: "Failed" },
  timed_out: { phase: "failed", label: "Timed out" },
  interrupted: { phase: "cancelled", label: "Interrupted" },
} satisfies Record<VerificationStatus, { phase: string; label: string }>;

const milliseconds = new Intl.NumberFormat(undefined, { style: "unit", unit: "millisecond" });
const bytes = new Intl.NumberFormat(undefined, { style: "unit", unit: "byte" });

function elapsedDuration(duration: number | null | undefined) {
  return duration == null ? undefined : milliseconds.format(duration);
}

function checkLabel(status: string) {
  return isVerificationStatus(status) ? verificationLabels[status] : { phase: "unknown", label: status };
}

export function VerificationResults(props: {
  verification: VerificationReport;
  finished: boolean;
  heading: "h3" | "h4";
  artifactBase?: string;
}) {
  const pending = () => props.verification.requiredChecks.filter((id) =>
    !props.verification.checks.some((check) => check.id === id));
  return (
    <div class="report-content findings">
      <Index each={props.verification.checks}>
        {(check) => <article class="finding verification-check">
          <div class="status-row">
            <Dynamic component={props.heading} class="implementation-summary">{check().id}</Dynamic>
            <StatusLabel {...checkLabel(check().status)} />
          </div>
          <Show when={check().attempt != null || check().durationMs != null || props.artifactBase && check().artifact}>
            <dl class="metadata">
              <Show when={check().attempt}>{(attempt) => <><dt>Attempt</dt><dd>{attempt()}</dd></>}</Show>
              <Show when={elapsedDuration(check().durationMs)}>
                {(duration) => <><dt>Duration</dt><dd>{duration()}</dd></>}
              </Show>
              <Show when={props.artifactBase ? check().artifact : undefined}>
                {(artifact) => <>
                  <dt>Evidence</dt>
                  <dd>
                    <a
                      href={`${props.artifactBase}/${artifact().sha256}`}
                      download={`verification-${artifact().sha256}.json`}
                    >
                      Download verification artifact
                    </a>
                    {" "}{bytes.format(artifact().sizeBytes)}
                  </dd>
                </>}
              </Show>
            </dl>
          </Show>
          <Show when={check().revision || check().resultTree || check().patchSha256}>
            <details class="profile-source">
              <summary>Checked Git inputs</summary>
              <dl class="metadata">
                <Show when={check().revision}>{(revision) => <><dt>Base revision</dt><dd><code>{revision()}</code></dd></>}</Show>
                <Show when={check().resultTree}>{(tree) => <><dt>Candidate tree</dt><dd><code>{tree()}</code></dd></>}</Show>
                <Show when={check().patchSha256}>{(patch) => <><dt>Patch SHA-256</dt><dd><code>{patch()}</code></dd></>}</Show>
              </dl>
            </details>
          </Show>
        </article>}
      </Index>
      <For each={pending()}>{(id) =>
        <article class="finding verification-check">
          <div class="status-row">
            <Dynamic component={props.heading} class="implementation-summary">{id}</Dynamic>
            <StatusLabel phase={props.finished ? "cancelled" : "queued"} label={props.finished ? "Not run" : "Pending"} />
          </div>
        </article>
      }</For>
    </div>
  );
}
