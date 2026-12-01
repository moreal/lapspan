import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFrames, exchangeModelFrames } from "./model-pipe.mjs";

async function main() {
  const [launcher, ...args] = process.argv.slice(2);
  if (!launcher?.startsWith("/")) throw new Error("Missing project sandbox launcher");
  const frames = readFrames(process.stdin);
  const input = (await frames.next()).value;
  if (!input || !(await frames.next()).done || !input.request || !input.gateway?.model) {
    throw new Error("Invalid project sandbox request");
  }
  const { endpoint, token, model } = input.gateway;
  if (typeof endpoint !== "string" || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/v1\/responses$/.test(endpoint) ||
      typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) {
    throw new Error("Invalid project model route");
  }
  const stopped = new AbortController();
  const child = spawn(launcher, args, { env: {}, stdio: ["pipe", "pipe", "ignore"] });
  const closed = once(child, "close");
  closed.catch(() => stopped.abort());
  child.stdin.on("error", () => stopped.abort());
  const terminate = () => {
    stopped.abort();
    child.kill("SIGTERM");
  };
  process.once("SIGTERM", terminate);
  process.once("SIGINT", terminate);
  try {
    const { stdout, projectCheckpoint } = await exchangeModelFrames(child, {
      descriptor: model,
      projectRequest: input.request,
      projectSession: input.projectSession,
      request: (body, signal) => fetch(endpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        redirect: "error",
        body: JSON.stringify(body),
        signal,
      }),
    }, stopped.signal, 256 * 1024, () => {});
    child.stdin.end();
    const [code] = await closed;
    if (code !== 0 || !stdout) throw new Error("Project Pi sandbox returned no result");
    process.stdout.write(JSON.stringify({ result: JSON.parse(stdout), ...(projectCheckpoint && { projectCheckpoint }) }) + "\n");
  } finally {
    terminate();
    await closed.catch(() => {});
  }
}

try {
  await main();
} catch {
  process.stderr.write("Project Pi sandbox could not finish its turn.\n");
  process.exitCode = 1;
}
