import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const webRoot = import.meta.dirname;
const sourceRoot = path.join(webRoot, "src");
const themePath = path.join(sourceRoot, "theme.css");
const componentTokenPath = path.join(sourceRoot, "ui", "component-tokens.css");

function declarations(source) {
  return new Set([...source.matchAll(/--([a-z0-9-]+)\s*:/g)].map((match) => `--${match[1]}`));
}

function block(source, selector) {
  const match = source.match(selector);
  if (!match || match.index === undefined) return "";
  const bodyStart = source.indexOf("{", match.index) + 1;
  let depth = 1;
  for (let index = bodyStart; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}") depth -= 1;
    if (depth === 0) return source.slice(bodyStart, index);
  }
  return "";
}

test("light and dark themes expose the same semantic color contract", () => {
  const source = readFileSync(themePath, "utf8");
  const light = declarations(block(source, /:root\s*,\s*\[data-theme="light"\]\s*\{/));
  const dark = declarations(block(source, /\[data-theme="dark"\]\s*\{/));
  const semanticColors = [...light].filter((name) => name.startsWith("--color-")).sort();

  assert.ok(semanticColors.length >= 30, "expected a complete semantic color contract");
  assert.deepEqual([...dark].filter((name) => name.startsWith("--color-")).sort(), semanticColors);
});

test("component tokens form a third layer and resolve through shared tokens", () => {
  assert.equal(existsSync(componentTokenPath), true, "component token layer is missing");
  const source = readFileSync(componentTokenPath, "utf8");
  const tokens = declarations(source);

  for (const required of [
    "--component-control-height",
    "--component-control-radius",
    "--component-row-height-dense",
    "--component-dialog-radius",
    "--component-conversation-measure",
  ]) assert.equal(tokens.has(required), true, `${required} is missing`);

  const directLiterals = source.match(/:\s*(?:#[0-9a-f]{3,8}|rgba?\(|\d+(?:\.\d+)?(?:px|rem))\s*;/gi) ?? [];
  assert.deepEqual(directLiterals, [], "component tokens must derive from scale or semantic tokens");
});

test("migrated component styles do not leak raw color, spacing, or radius values", () => {
  const styleDirectories = ["ui", "patterns", "screens", "insights"].map((directory) => path.join(sourceRoot, directory));
  const violations = [];

  for (const directory of styleDirectories) {
    const styleFiles = readdirSync(directory).filter((name) => name.endsWith(".css") && name !== "component-tokens.css");
    for (const name of styleFiles) {
      const source = readFileSync(path.join(directory, name), "utf8");
      for (const [lineIndex, line] of source.split("\n").entries()) {
        if (/#[0-9a-f]{3,8}|rgba?\(/i.test(line) ||
            /(?:gap|padding(?:-[a-z]+)?|margin(?:-[a-z]+)?|border-radius)\s*:\s*\.?\d/i.test(line)) {
          violations.push(`${path.basename(directory)}/${name}:${lineIndex + 1}`);
        }
      }
    }
  }

  assert.deepEqual(violations, []);
});

test("product styles never opt into accidental property animation", () => {
  const cssFiles = [
    path.join(sourceRoot, "styles.css"),
    path.join(sourceRoot, "theme.css"),
    ...(existsSync(componentTokenPath) ? [componentTokenPath] : []),
    path.join(sourceRoot, "ui", "primitives.css"),
    path.join(sourceRoot, "patterns", "patterns.css"),
    path.join(sourceRoot, "screens", "screens.css"),
  ];
  const violations = cssFiles.flatMap((file) => readFileSync(file, "utf8").split("\n")
    .map((line, index) => ({ file: path.basename(file), index: index + 1, line }))
    .filter(({ line }) => /transition(?:-property)?\s*:\s*all(?:\s|;)/.test(line))
    .map(({ file, index }) => `${file}:${index}`));

  assert.deepEqual(violations, []);
});
