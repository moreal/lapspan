import { FormField } from "./ui/form-field";
import { issueBlockedFilter } from "./issue-triage";

export function IssueDependencyFilter(props: { blocked?: boolean; onChange?: (blocked: boolean | undefined) => void }) {
  return <FormField.Select label="Dependencies" name="blocked" value={props.blocked === undefined ? "" : String(props.blocked)}
      onChange={(event) => props.onChange?.(issueBlockedFilter(event.currentTarget.value))}>
      <option value="">Any dependencies</option>
      <option value="true">Blocked</option>
      <option value="false">No open blockers</option>
    </FormField.Select>;
}
