import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { ToolCall } from "@earendil-works/pi-ai";
import type { defineTool, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Type } from "typebox";

const scopes = {
  correctness: "Review changed behavior for incomplete handling.",
  tests: "Check whether the patch includes regression tests.",
};

type Profile = keyof typeof scopes;

type Evidence = {
  file: string;
  line: number;
  evidence: string;
};

type Finding = Evidence & { message: string };

type Report = {
  profile: Profile;
  evidence: Evidence[];
  findings: Finding[];
};

type Action =
  | { type: "delegate"; profile: Profile; scope: string }
  | { type: "wait" }
  | { type: "finalize"; findings: Finding[] };

type Proposal = { goal: string; scope: string; criteria: string; questions: string };
type ReviewOutput = {
  proposal?: Proposal;
  report?: Report;
  actions?: Action[];
};

type ReviewRequest =
  | { role: "orchestrator"; phase: "plan" | "refine" }
  | { role: "orchestrator"; phase: "synthesize"; reports: Report[] }
  | { role: "reviewer"; profile: Profile; patch?: string };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProfile(value: unknown): value is Profile {
  return value === "correctness" || value === "tests";
}

function isEvidence(value: unknown): value is Evidence {
  return isRecord(value) && typeof value.file === "string" && value.file.length > 0 &&
    typeof value.line === "number" && Number.isSafeInteger(value.line) && value.line > 0 &&
    typeof value.evidence === "string";
}

function isReport(value: unknown): value is Report {
  return isRecord(value) && isProfile(value.profile) &&
    Array.isArray(value.evidence) && value.evidence.every(isEvidence) &&
    Array.isArray(value.findings) && value.findings.every((finding) =>
      isEvidence(finding) && "message" in finding && typeof finding.message === "string");
}

export function parseReview(value: Record<string, unknown>): ReviewRequest {
  if (value.role === "reviewer" && isProfile(value.profile) &&
      (value.patch === undefined || typeof value.patch === "string")) {
    return { role: "reviewer", profile: value.profile, patch: value.patch };
  }
  if (value.role === "orchestrator") {
    if (value.phase === "plan" || value.phase === "refine") return { role: "orchestrator", phase: value.phase };
    if (value.phase === "synthesize" && Array.isArray(value.reports) &&
        value.reports.length === 2 && value.reports.every(isReport) &&
        value.reports[0].profile !== value.reports[1].profile) {
      return { role: "orchestrator", phase: "synthesize", reports: value.reports };
    }
  }
  throw new Error("Expected a review plan, two distinct reviewer reports, or a reviewer profile and patch");
}

function additions(patch: string): Evidence[] {
  const changes: Evidence[] = [];
  let file: string | undefined;
  let line = 0;
  let oldRemaining = 0;
  let newRemaining = 0;
  for (const text of patch.split(/\r?\n/)) {
    if (text.startsWith("diff --git ") || (oldRemaining + newRemaining === 0 && text.startsWith("--- "))) {
      file = undefined;
      oldRemaining = 0;
      newRemaining = 0;
    } else if (oldRemaining + newRemaining === 0 && text.startsWith("+++ ")) {
      const path = text.slice(4).split("\t", 1)[0];
      file = path === "/dev/null" ? undefined : path.replace(/^b\//, "");
    } else if (text.startsWith("@@ ")) {
      const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
      if (!hunk) continue;
      oldRemaining = Number(hunk[1] ?? "1");
      line = Number(hunk[2]);
      newRemaining = Number(hunk[3] ?? "1");
    } else if (file && newRemaining > 0 && (text.startsWith(" ") || text.startsWith("+"))) {
      if (text.startsWith("+")) {
        changes.push({ file, line, evidence: text.slice(1) });
      } else {
        oldRemaining -= 1;
      }
      line += 1;
      newRemaining -= 1;
    } else if (oldRemaining > 0 && text.startsWith("-")) {
      oldRemaining -= 1;
    }
  }
  return changes;
}

function reviewPatch(profile: Profile, patch: string): Report {
  const changed = additions(patch);
  const first = changed.find((entry) => entry.evidence.trim());
  const test = changed.find((entry) => /(?:^|\/)(?:tests?|__tests__)\/|[._-](?:test|spec)\.[^/]+$/.test(entry.file));
  const evidence = profile === "tests" ? test ?? first : first;
  const findings = profile === "correctness"
    ? changed.filter((entry) => /^\s*(?:\/\/|#|\/\*|\*)\s*(?:TODO|FIXME)\b/.test(entry.evidence))
      .map((entry) => ({ ...entry, message: "Changed code contains an unresolved TODO or FIXME." }))
    : first && !test
      ? [{ ...first, message: "The patch adds code without adding a regression test." }]
      : [];
  return { profile, evidence: evidence ? [evidence] : [], findings };
}

function toolCall(name: string, args: ToolCall["arguments"], index: number): ToolCall {
  return { type: "toolCall", id: `${name}-${index}`, name, arguments: args };
}

function result(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined };
}

export function createReviewTurn(
  request: ReviewRequest,
  type: typeof Type,
  tool: typeof defineTool,
  artifactPath?: string,
) {
  const actions: Action[] = [];
  let report: Report | undefined;
  let proposal: Proposal | undefined;
  const tools: ToolDefinition[] = [];

  if (request.role === "reviewer") {
    const { profile, patch } = request;
    tools.push(tool({
      name: "review_patch",
      label: "Review patch",
      description: "Inspect the declared patch for the assigned review profile.",
      parameters: type.Object({}),
      async execute() {
        if (artifactPath !== undefined && !isAbsolute(artifactPath)) {
          throw new Error("Expected an absolute artifact path");
        }
        if (artifactPath === undefined && patch === undefined) throw new Error("Expected a declared patch");
        report = reviewPatch(profile, artifactPath ? await readFile(artifactPath, "utf8") : patch ?? "");
        return result(JSON.stringify(report));
      },
    }));
  } else if (request.phase === "refine") {
    tools.push(tool({
      name: "propose_requirements",
      label: "Propose requirements",
      description: "Draft scope, completion criteria and questions for the issue owner to review.",
      parameters: type.Object({
        goal: type.String({ minLength: 1 }),
        scope: type.String({ minLength: 1 }),
        criteria: type.String({ minLength: 1 }),
        questions: type.String(),
      }),
      async execute(_id, args) {
        proposal = args;
        return result("Draft requirements are ready for review.");
      },
    }));
  } else if (request.phase === "plan") {
    tools.push(tool({
      name: "delegate",
      label: "Delegate review",
      description: "Request one independent review.",
      parameters: type.Object({
        profile: type.Union([type.Literal("correctness"), type.Literal("tests")]),
        scope: type.String({ minLength: 1 }),
      }),
      async execute(_id, args) {
        actions.push({ type: "delegate", profile: args.profile, scope: args.scope });
        return result(`Delegated ${args.profile}.`);
      },
    }), tool({
      name: "wait",
      label: "Wait for reviews",
      description: "Yield until the delegated reviews return.",
      parameters: type.Object({}),
      async execute() {
        actions.push({ type: "wait" });
        return result("Waiting for review results.");
      },
    }));
  } else {
    tools.push(tool({
      name: "finalize",
      label: "Finalize review",
      description: "Submit findings grounded in the reviewer reports.",
      parameters: type.Object({
        findings: type.Array(type.Object({
          file: type.String({ minLength: 1 }),
          line: type.Integer({ minimum: 1 }),
          evidence: type.String(),
          message: type.String({ minLength: 1 }),
        })),
      }),
      async execute(_id, args) {
        actions.push({ type: "finalize", findings: args.findings });
        return result("Review finalized.");
      },
    }));
  }

  return {
    tools,
    call(index: number, prompt: string): ToolCall | undefined {
      if (request.role === "reviewer") {
        return index === 0 ? toolCall("review_patch", {}, index) : undefined;
      }
      if (request.phase === "refine") {
        if (index !== 0) return undefined;
        const input: unknown = JSON.parse(prompt);
        if (!isRecord(input) || typeof input.title !== "string" || typeof input.goal !== "string") {
          throw new Error("Expected issue title and goal");
        }
        const context = typeof input.context === "string" ? input.context.trim() : "";
        const priorCriteria = typeof input.criteria === "string" ? input.criteria.trim() : "";
        const criteria = [
          priorCriteria,
          "Record one concrete example that demonstrates the requested outcome.",
          "Check a relevant failure or edge case and report the result with evidence.",
        ].filter(Boolean).join("\n");
        return toolCall("propose_requirements", {
          goal: input.goal.trim(),
          scope: context || `Work on the behavior described by “${input.title.trim()}”. Keep unrelated changes outside this issue.`,
          criteria,
          questions: "What example should be used as the acceptance case? Are there compatibility requirements?",
        }, index);
      }
      if (request.phase === "plan") {
        const profile = (Object.keys(scopes) as Profile[])[index];
        if (profile) return toolCall("delegate", { profile, scope: scopes[profile] }, index);
        return index === Object.keys(scopes).length ? toolCall("wait", {}, index) : undefined;
      }
      if (index !== 0) return undefined;
      const input: unknown = JSON.parse(prompt);
      if (!isRecord(input) || !Array.isArray(input.reports) || !input.reports.every(isReport)) {
        throw new Error("The model did not receive reviewer reports");
      }
      const findings = new Map<string, Finding>();
      for (const finding of input.reports.flatMap((entry) => entry.findings)) {
        const key = JSON.stringify([finding.file, finding.line, finding.message, finding.evidence]);
        findings.set(key, finding);
      }
      return toolCall("finalize", { findings: [...findings.values()] }, index);
    },
    output(): ReviewOutput {
      return request.role === "reviewer" ? { report } : request.phase === "refine" ? { proposal } : { actions };
    },
  };
}
