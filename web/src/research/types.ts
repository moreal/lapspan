import type { NextStep } from "../central-api";

export type Subject = "implementation" | "reviewer" | "loop";
export type Arm = {
  id: string;
  model: string;
  skill: string;
  revision: string;
  instructions: string;
  snapshot?: string;
  repositoryDigest?: string;
  documentDigest?: string;
  network: "none" | "allowlisted";
  memoryMiB: number;
  timeoutMs: number;
};
export type Plan = {
  question: string;
  subject: Subject;
  evalSetId: string;
  arms: Arm[];
  repetitions: number;
  criteria: string;
  capNanoUsd: number;
};
export type EvalCase = { id: string; input: string; sourceRun?: string; snapshot?: string };
export type EvalSet = { id: string; name: string; digest: string; cases: EvalCase[] };
export type Turn = { id: string; role: "loop" | "user" | "system"; text: string; atMs: number };
export type ResearchSession = {
  id: string; title: string; subject: Subject; turns: Turn[];
  plan?: Plan; revision: number; digest?: string; status: string; reason?: string;
};
export type ObservationEvent = {
  name: string;
  kind?: string;
  input?: string;
  output?: string;
  parent?: string;
  startedAtMs?: number;
  finishedAtMs?: number;
};
export type SandboxReadback = {
  network: string;
  workspace: string;
  cpuPercent: number;
  memoryBytes: number;
  maxProcesses: number;
  timeoutMs: number;
  runtimeDigest: string;
  modelProvider: string;
  modelVersion: string;
  inputDigest: string;
  instructionsDigest: string;
};
export type Observation = {
  actual: Arm; output: string; durationMs: number; costNanoUsd: number;
  events: ObservationEvent[];
  complete: boolean;
  sandbox?: SandboxReadback;
  repository?: ObservedRepository;
  documentDigest?: string;
};
export type RepositoryCheck = { exitCode: number; output: string };
export type ObservedRepository = { digest: string; revision: string; build: RepositoryCheck; test: RepositoryCheck };
export type Trial = {
  id: string; caseId: string; armId: string; repetition: number; status: string;
  observation?: Observation; passed?: boolean; reason?: string;
};
export type Finding = { summary: string; decision: "adopt" | "reject" | "hold"; candidateArmId?: string; evidenceDigest: string };
export type ResearchExperiment = {
  id: string; sessionId: string; revision: number; planDigest: string; plan: Plan; status: string;
  trials: Trial[]; finding?: Finding; appliedVersion?: string; previousVersion?: string;
};
export type PlanRevision = { sessionId: string; revision: number; digest: string; plan: Plan };
export type ResearchState = {
  sessions: ResearchSession[]; experiments: ResearchExperiment[]; evalSets: EvalSet[];
  autoRegister: boolean; capNanoUsd: number; activeLoopVersion?: string; revisions?: PlanRevision[];
  nextSteps: Record<string, NextStep>;
};
export type ResearchCommand =
  | { kind: "createSession"; title: string; subject: Subject; text: string }
  | { kind: "turn"; sessionId: string; text: string; nonce: string; revision: number }
  | { kind: "plan"; sessionId: string; revision: number; plan: Plan }
  | { kind: "submit"; sessionId: string; revision: number }
  | { kind: "evalSet"; name: string; cases: (EvalCase & { expected: string })[] }
  | { kind: "policy"; autoRegister: boolean; capNanoUsd: number }
  | { kind: "cancel" | "rollback"; experimentId: string };
