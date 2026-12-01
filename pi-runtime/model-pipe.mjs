const maxFrame = 1024 * 1024;
const maxResponse = 2 * 1024 * 1024;
const maxRequests = 64;
const chunkSize = 16 * 1024;

export async function* readFrames(stream, limit = maxFrame) {
  let segments = [];
  let size = 0;
  for await (const chunk of stream) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const next = newline < 0 ? chunk.length : newline;
      const bytes = chunk.subarray(start, next);
      size += bytes.length;
      if (size > limit) throw new Error("Model pipe frame exceeds its limit");
      segments.push(bytes);
      if (newline >= 0) {
        yield JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(segments, size)));
        segments = [];
        size = 0;
        start = newline + 1;
      } else {
        start = next;
      }
    }
  }
  if (size !== 0) throw new Error("Model pipe ended with an incomplete frame");
}

export function writeFrame(writable, frame) {
  const line = JSON.stringify(frame) + "\n";
  if (Buffer.byteLength(line) > maxFrame) throw new Error("Model pipe frame exceeds its limit");
  return new Promise((resolve, reject) => {
    writable.write(line, (error) => error ? reject(error) : resolve());
  });
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function openModelPipe(input = process.stdin, output = process.stdout) {
  const iterator = readFrames(input)[Symbol.asyncIterator]();
  async function next() {
    const frame = await iterator.next();
    if (frame.done || !object(frame.value)) throw new Error("Model host closed the pipe");
    return frame.value;
  }
  const hello = await next();
  const model = hello.model;
  if (hello.kind !== "hello" || !object(model) || typeof model.id !== "string" || !model.id ||
      !Number.isSafeInteger(model.contextWindow) || model.contextWindow < 1 ||
      !Number.isSafeInteger(model.maxTokens) || model.maxTokens < 1 || model.maxTokens > model.contextWindow) {
    throw new Error("Invalid model pipe descriptor");
  }
  let pending = false;
  let broken = false;
  const fetch = async (resource, options) => {
    const request = new Request(resource, options);
    if (broken || pending || request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") {
      throw new Error("Unsupported model pipe request");
    }
    request.signal.throwIfAborted();
    pending = true;
    try {
      const body = await request.json();
      await writeFrame(output, { kind: "model", body });
      const header = await next();
      if (header.kind !== "response" || !Number.isSafeInteger(header.status) || header.status < 200 ||
          header.status > 599 || (header.contentType !== null && typeof header.contentType !== "string")) {
        throw new Error("Invalid model pipe response");
      }
      async function readChunk() {
        const frame = await next();
        if (frame.kind === "end") {
          pending = false;
          return;
        }
        if (frame.kind !== "chunk" || typeof frame.data !== "string") throw new Error("Invalid model pipe chunk");
        const bytes = Buffer.from(frame.data, "base64");
        if (bytes.toString("base64") !== frame.data) throw new Error("Invalid model pipe encoding");
        return bytes;
      }
      let reading;
      let cancelling = false;
      const stream = new ReadableStream({
        async pull(controller) {
          try {
            reading = readChunk();
            const data = await reading;
            if (cancelling) return;
            if (data) controller.enqueue(data);
            else controller.close();
          } catch (error) {
            broken = true;
            if (!cancelling) controller.error(error);
          } finally {
            reading = undefined;
          }
        },
        async cancel() {
          cancelling = true;
          try {
            await reading;
            while (pending) await readChunk();
          }
          catch { broken = true; }
        },
      });
      return new Response(stream, {
        status: header.status,
        headers: header.contentType === null ? {} : { "content-type": header.contentType },
      });
    } catch (error) {
      broken = true;
      throw error;
    }
  };
  return { model: { id: model.id, contextWindow: model.contextWindow, maxTokens: model.maxTokens }, fetch, close: () => input.destroy() };
}

export async function exchangeModelFrames(child, model, signal, outputLimit, onBudgetDenied) {
  await writeFrame(child.stdin, { kind: "hello", model: model.descriptor });
  let result;
  let count = 0;
  for await (const frame of readFrames(child.stdout)) {
    if (!object(frame) || result !== undefined) throw new Error("Invalid model pipe frame");
    if (frame.kind !== "model") {
      result = JSON.stringify(frame);
      if (Buffer.byteLength(result) > outputLimit) throw new Error("Model pipe result exceeds its limit");
      continue;
    }
    if (!object(frame.body) || ++count > maxRequests) throw new Error("Invalid model request frame");
    signal.throwIfAborted();
    const response = await model.request(frame.body, signal);
    if (response.status === 402) onBudgetDenied(response.headers.get("x-pika-required-nano-usd"));
    await writeFrame(child.stdin, { kind: "response", status: response.status, contentType: response.headers.get("content-type") });
    let total = 0;
    for await (const chunk of response.body ?? []) {
      signal.throwIfAborted();
      total += chunk.length;
      if (total > maxResponse) throw new Error("Model pipe response exceeds its limit");
      for (let start = 0; start < chunk.length; start += chunkSize) {
        const data = Buffer.from(chunk.subarray(start, start + chunkSize)).toString("base64");
        await writeFrame(child.stdin, { kind: "chunk", data });
      }
    }
    await writeFrame(child.stdin, { kind: "end" });
    if (response.status === 402) break;
  }
  return { stdout: result ?? "" };
}
