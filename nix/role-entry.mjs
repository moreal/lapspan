#!@executable@ --experimental-import-meta-resolve
import { isAbsolute } from "node:path";
import { text } from "node:stream/consumers";
import { parseRequest, runSession } from "@runtime@/runtime.ts";

const profile = "@profile@";
const role = "@role@";

let code = "INVALID_REQUEST";
try {
  const [flag, artifactPath, ...extra] = process.argv.slice(2);
  if (flag !== undefined && (flag !== "--artifact" || !artifactPath || !isAbsolute(artifactPath) || extra.length)) {
    throw new Error("Expected an optional --artifact followed by an absolute staged path");
  }
  const request = parseRequest(JSON.parse(await text(process.stdin)));
  if (request.role !== role || (role === "reviewer" && request.review?.profile !== profile)) {
    throw new Error(`This runtime only accepts the ${profile} profile`);
  }

  code = "RUNTIME_ERROR";
  console.log(JSON.stringify(await runSession(request, {
    artifactPath,
    sdkDir: "@runtime@/node_modules/@earendil-works/pi-coding-agent",
  })));
} catch (error) {
  console.log(JSON.stringify({
    version: 1,
    ok: false,
    error: { code, message: error instanceof Error ? error.message : String(error) },
  }));
  process.exitCode = 1;
}
