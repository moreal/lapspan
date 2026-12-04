import { createMemo, createSignal, For, Show } from "solid-js";
import { CodeBlock } from "./code-block";
import { patchFiles } from "./patch-files";
import { downloadText } from "./text-download";

export function ResultDiff(props: { source: string; filename: string; checksum?: string | null }) {
  const files = createMemo(() => patchFiles(props.source));
  const [selection, setSelection] = createSignal("");
  const selected = () => selection() ? files()[Number(selection())] : undefined;
  return <div class="result-diff">
    <div class="result-diff-actions">
      <Show when={files().length > 1}>
        <label class="field">Changed files
          <select class="input" value={selection()} onChange={(event) => setSelection(event.currentTarget.value)}>
            <option value="">All files ({files().length})</option>
            <For each={files()}>{(file, index) => <option value={String(index())}>{file.path}</option>}</For>
          </select>
        </label>
      </Show>
      <button type="button" class="review-action" onClick={() => downloadText(props.filename, props.source, "text/x-diff")}>
        Download patch
      </button>
    </div>
    <Show when={props.checksum}><p class="muted">Patch SHA-256 <code>{props.checksum}</code></p></Show>
    <CodeBlock source={selected()?.source ?? props.source} language="diff" label={selected()?.path} />
  </div>;
}
