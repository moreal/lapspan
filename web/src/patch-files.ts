const gitHeader = /^diff --git (.+)$/gm;
const pathEscapes: Readonly<Record<string, string>> = {
  a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r",
};

function gitPath(value: string) {
  if (!value.startsWith('"')) return value;
  return value.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\[abtnvfr\\"]/g, (escaped) => {
    if (escaped.length === 2) return pathEscapes[escaped[1]] ?? escaped[1];
    const bytes = escaped.split("\\").slice(1).map((byte) => Number.parseInt(byte, 8));
    return new TextDecoder().decode(Uint8Array.from(bytes));
  });
}

function filePath(source: string, header: string) {
  const metadata = source.split(/^@@|^GIT binary patch$/m, 1)[0];
  const destination = /^(?:rename|copy) to (.+)$/m.exec(metadata)?.[1];
  if (destination) return gitPath(destination);

  const paths = [/^\+\+\+ (.+)$/m, /^--- (.+)$/m];
  for (const pattern of paths) {
    const path = pattern.exec(metadata)?.[1]?.split("\t", 1)[0];
    if (path && path !== "/dev/null") return gitPath(path).replace(/^[ab]\//, "");
  }

  const quoted = /^(?:"(?:[^"\\]|\\.)+"|a\/.+?) ("(?:[^"\\]|\\.)+")$/.exec(header)?.[1];
  if (quoted) return gitPath(quoted).replace(/^b\//, "");

  const breaks = [...header.matchAll(/ b\//g)];
  const same = breaks.find(({ index }) => header.slice(2, index) === header.slice(index + 3));
  const boundary = same ?? breaks.at(0);
  return boundary ? header.slice(boundary.index + 3) : header;
}

export function patchFiles(source: string) {
  const headers = [...source.matchAll(gitHeader)];
  return headers.map((match, index) => {
    const part = source.slice(match.index, headers[index + 1]?.index);
    return { path: filePath(part, match[1]), source: part };
  });
}
