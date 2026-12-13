import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const webRoot = import.meta.dirname;
const sourceRoot = path.join(webRoot, "src");
const scalePath = path.join(sourceRoot, "design-tokens.css");
const themePath = path.join(sourceRoot, "theme.css");
const componentTokenPath = path.join(sourceRoot, "ui", "component-tokens.css");

function declarations(source) {
  return new Set([...source.matchAll(/--([a-z0-9-]+)\s*:/g)].map((match) => `--${match[1]}`));
}

test("the Linear scale uses warm neutrals and a violet accent without the old brand scale", () => {
  const source = readFileSync(scalePath, "utf8");

  assert.match(source, /--scale-color-neutral-50:\s*oklch\(/);
  assert.match(source, /--scale-color-accent-600:\s*oklch\(/);
  assert.match(source, /--scale-font-size-4-5:\s*\.9375rem/);
  assert.match(source, /--scale-font-weight-semibold:\s*600/);
  assert.doesNotMatch(source, /--scale-color-brand-/);
});

test("light dark and system themes resolve one semantic color contract", () => {
  const source = readFileSync(themePath, "utf8");
  const semanticColors = [...source.matchAll(/(--color-[a-z0-9-]+)\s*:\s*light-dark\(/g)].map((match) => match[1]);

  assert.ok(semanticColors.length >= 30, "expected a complete semantic color contract");
  assert.equal(new Set(semanticColors).size, semanticColors.length, "semantic colors must be declared once");
  assert.match(source, /\[data-theme="dark"\]\s*\{\s*color-scheme:\s*dark;/);
  assert.match(source, /\[data-theme="system"\]\s*\{\s*color-scheme:\s*light dark;/);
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
  assert.match(source, /--component-control-height:\s*var\(--scale-size-8\)/);
  assert.match(source, /--component-control-height-large:\s*var\(--scale-size-9\)/);
  assert.match(source, /--component-row-height-dense:\s*var\(--scale-size-9\)/);
  assert.match(source, /--component-row-height-touch:\s*var\(--scale-size-11\)/);
});

test("all product styles use the shared spacing, type and radius scales", () => {
  const violations = [];
  for (const file of readdirSync(sourceRoot, { recursive: true }).filter(name => name.endsWith(".css"))) {
    const source = readFileSync(path.join(sourceRoot, file), "utf8");
    for (const [, property, value] of source.matchAll(/\b((?:row-|column-)?gap|padding(?:-[a-z-]+)?|margin(?:-[a-z-]+)?|font-size|border-radius)\s*:\s*([^;}]+)/g)) {
      if (/(?:^|[\s,(])-?[\d.]+(?:px|r?em)\b/.test(value)) violations.push({ file, property, value });
    }
  }
  assert.deepEqual(violations, []);
});

test("product screens cannot bring back the retired control styles", () => {
  const styles = readFileSync(path.join(sourceRoot, "styles.css"), "utf8");
  const retired = /^(?:input|field|field-description|card|count|review-action|primary-link|secondary-submit|budget-secondary)$/;
  assert.doesNotMatch(styles, /@layer legacy|button\[type=["']submit["']\]/);
  for (const [, name] of styles.matchAll(/\.([a-z][\w-]*)/g)) assert.doesNotMatch(name, retired);
  for (const file of readdirSync(sourceRoot, { recursive: true }).filter(name => name.endsWith(".tsx"))) {
    const source = readFileSync(path.join(sourceRoot, file), "utf8");
    for (const [, classes] of source.matchAll(/\bclass=["']([^"']+)["']/g)) {
      for (const name of classes.split(/\s+/)) assert.doesNotMatch(name, retired, file);
    }
    for (const [, list] of source.matchAll(/\bclassList=\{\{([^}]+)\}\}/g)) {
      for (const [, name] of list.matchAll(/["']?([\w-]+)["']?\s*:/g)) assert.doesNotMatch(name, retired, file);
    }
  }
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

test("the workspace and catalog use one violet accent scale", () => {
  const scale = readFileSync(scalePath, "utf8");
  for (const step of [100, 400, 600, 800]) {
    const color = scale.match(new RegExp(`--scale-color-accent-${step}:\\s*oklch\\([^)]*\\s(\\d+)\\)`));
    assert.equal(Number(color?.[1]), 275, `unexpected accent hue at ${step}`);
  }
  const theme = readFileSync(themePath, "utf8");
  for (const role of ["bg-brand-solid", "fg-brand", "fg-link", "bg-selected", "stroke-focus"]) {
    const value = theme.match(new RegExp(`--color-${role}:([^;]+);`))?.[1];
    assert.ok(value, role);
    assert.equal(value.match(/var\(--scale-color-accent-/g)?.length, 2, role);
  }
});

test("product CSS uses the shared color roles and every design token resolves", () => {
  const files = readdirSync(sourceRoot, { recursive: true }).filter(file => file.endsWith(".css"));
  const styles = files.map(file => [file, readFileSync(path.join(sourceRoot, file), "utf8")]);
  const known = declarations(styles.map(([, css]) => css).join("\n"));
  for (const [file, css] of styles) {
    if (file !== "theme.css" && file !== "design-tokens.css") {
      assert.doesNotMatch(css, /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab)\(|var\(--scale-color-/i, file);
    }
    for (const [, name] of css.matchAll(/var\((--[\w-]+)\)/g)) {
      if (name.startsWith("--kb-") || name.startsWith("--trajectory-")) continue;
      assert.ok(known.has(name), `${file} references undefined ${name}`);
    }
  }
});

test("workspace menus use the design system overlay boundary", () => {
  const violations = [];
  for (const file of readdirSync(sourceRoot, { recursive: true })) {
    if (!file.endsWith(".tsx") || file.startsWith("ui/") || file.endsWith(".stories.tsx")) continue;
    const source = readFileSync(path.join(sourceRoot, file), "utf8");
    if (/@kobalte\/core\/(dropdown-menu|menu)\b|\b(?:role|aria-haspopup)=["']menu["']/.test(source)) violations.push(file);
  }
  assert.deepEqual(violations, [], "Use ActionMenu from the shared UI package");
});
