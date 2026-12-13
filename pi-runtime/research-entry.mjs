import { openModelPipe, writeFrame } from "./model-pipe.mjs";
import { researchStage, runResearchTurn } from "./research-turn.ts";

try {
  const [stage, broker, ...rest] = process.argv.slice(2);
  if (!researchStage(stage) || broker !== "--model-broker" || rest.length) throw new Error("Invalid research launcher invocation");
  const pipe = await openModelPipe(process.stdin, process.stdout, { project: true });
  try {
    await writeFrame(process.stdout, await runResearchTurn(pipe.projectRequest, pipe, stage));
  } finally {
    pipe.close();
  }
} catch {
  process.stderr.write("Research Pi sandbox could not finish its turn.\n");
  process.exitCode = 1;
}
