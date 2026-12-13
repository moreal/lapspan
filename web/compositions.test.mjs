import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import ts from "typescript";

const root = join(import.meta.dirname, "src");
const screens = readdirSync(root, { recursive: true })
  .filter(file => file.endsWith(".tsx") && !file.startsWith("ui/") && !file.endsWith(".stories.tsx"));

function violations(file, source) {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  const issues = [];
  function check(node) {
    const requireComponent = name => issues.push(`${file}:${ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1} use ${name}`);
    if (ts.isImportDeclaration(node) && node.moduleSpecifier.text?.startsWith("@kobalte/core")) {
      requireComponent("the shared UI package");
    }
    if (ts.isJsxElement(node) && node.children.some(child => ts.isJsxText(child) && child.text.trim() === "First page")) {
      requireComponent("PaginationControls");
    }
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const element = node.tagName.getText(ast);
      const attributes = Object.fromEntries(node.attributes.properties.flatMap(prop => {
        if (!ts.isJsxAttribute(prop) || !prop.initializer) return [];
        const value = ts.isJsxExpression(prop.initializer) ? prop.initializer.expression : prop.initializer;
        return value && ts.isStringLiteralLike(value) ? [[prop.name.getText(ast), value.text]] : [];
      }));
      const classes = attributes.class?.split(/\s+/) ?? [];
      if (element === "select" || element === "textarea" || (element === "input" && attributes.type !== "hidden") ||
          classes.includes("ui-input") || classes.includes("ui-field")) requireComponent("FormField");
      if (classes.includes("ui-action")) requireComponent("ActionButton or ActionLink");
      if (attributes.role === "menu" || attributes["aria-haspopup"] === "menu") requireComponent("ActionMenu");
      if (element === "Dialog.Trigger") requireComponent("ConfirmationDialog or the shared dialog pattern");
      if (element === "nav" && classes.some(name => ["issue-view-tabs", "work-inbox-nav", "ui-tabs-list", "ui-route-tabs"].includes(name))) requireComponent("RouteTabs");
      if (attributes.role === "tablist" || attributes.role === "tab") requireComponent("PanelTabs");
      if (element === "div" && classes.includes("issue-view-tabs")) requireComponent("SegmentedFilter");
    }
    ts.forEachChild(node, check);
  }
  check(ast);
  return issues;
}

test("screens compose labeled controls, route links, filters and panels through the design system", () => {
  assert.deepEqual(screens.flatMap(file => violations(file, readFileSync(join(root, file), "utf8"))), []);
});

test("composition checks catch native lookalikes and allow hidden values and custom navigation", () => {
  for (const [snippet, component] of [
    ['<input type="text" />', "FormField"],
    ['<select />', "FormField"],
    ['<button class="ui-action" />', "ActionButton"],
    ['<div role={"tablist"} />', "PanelTabs"],
    ['<nav class="ui-tabs-list" />', "RouteTabs"],
    ['<div class="issue-view-tabs" />', "SegmentedFilter"],
    ['<ActionButton>First page</ActionButton>', "PaginationControls"],
    ['<div role="menu" />', "ActionMenu"],
    ['<Dialog.Trigger>Delete</Dialog.Trigger>', "ConfirmationDialog"],
    ['import { TextField } from "@kobalte/core/text-field"', "shared UI"],
  ]) assert.ok(violations("sample.tsx", snippet).some(issue => issue.includes(component)), snippet);
  assert.deepEqual(violations("sample.tsx", '<><input type="hidden" name="id" /><nav aria-label="Projects" /></>'), []);
});

test("the common stylesheet owns design system layer order for every shared component", () => {
  const imports = readFileSync(join(root, "styles.css"), "utf8");
  for (const file of readdirSync(join(root, "ui"))) {
    if (file.includes(".stories.")) continue;
    if (file.endsWith(".css")) assert.ok(imports.includes(`@import "./ui/${file}" layer(design-system);`), file);
    if (file.endsWith(".tsx")) assert.doesNotMatch(readFileSync(join(root, "ui", file), "utf8"), /import .*\.css["']/);
  }
});
