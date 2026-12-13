import type { ResearchCommand } from "./types";

export const maxCases = 64;
export const caseIdPattern = "[A-Za-z0-9_\\-]+";
const validId = /^[A-Za-z0-9_-]{1,128}$/;

export function evaluationSetCommand(form: FormData, caseKeys: readonly string[]): Extract<ResearchCommand, { kind: "evalSet" }> {
  const read = (field: string) => String(form.get(field) ?? "");
  const encoder = new TextEncoder();
  const limit = (value: string, label: string, bytes: number) => {
    if (encoder.encode(value).length > bytes) throw new Error(`${label} must be ${bytes.toLocaleString()} UTF-8 bytes or fewer.`);
    if (value.includes("\0")) throw new Error(`${label} must be plain text.`);
  };
  const name = read("name").trim();
  if (!name) throw new Error("Enter a name for the evaluation set.");
  limit(name, "Evaluation set name", 160);
  if (!caseKeys.length || caseKeys.length > maxCases) throw new Error(`Enter between 1 and ${maxCases} cases.`);

  const ids = new Set<string>();
  const cases = caseKeys.map((key, index) => {
    const label = `Case ${index + 1}`;
    const id = read(`${key}-id`).trim();
    const input = read(`${key}-input`);
    const expected = read(`${key}-expected`);
    const sourceRun = read(`${key}-sourceRun`).trim();
    const snapshot = read(`${key}-snapshot`);
    if (!validId.test(id)) throw new Error(`${label} ID must contain 1–128 letters, digits, hyphens, or underscores.`);
    if (ids.has(id)) throw new Error(`${label} needs a unique ID.`);
    ids.add(id);
    if (!input.trim()) throw new Error(`${label} needs an input.`);
    if (!expected.trim()) throw new Error(`${label} needs an expected output.`);
    limit(input, `${label} input`, 8192);
    limit(expected, `${label} expected output`, 8192);
    if (sourceRun && !validId.test(sourceRun)) throw new Error(`${label} source run ID must contain 1–128 letters, digits, hyphens, or underscores.`);
    limit(snapshot, `${label} snapshot`, 65_536);
    return {
      id, input, expected,
      ...(sourceRun && { sourceRun }),
      ...(snapshot.trim() && { snapshot }),
    };
  });
  return { kind: "evalSet", name, cases };
}
