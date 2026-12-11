import { test } from "node:test";
import assert from "node:assert/strict";
import { promptFor } from "../src/bundle.mjs";
import { outsideEditable, pathsInLog } from "../src/tasks.mjs";
import { policy } from "./fixtures.mjs";

test("failed-check logs yield repository paths and skip dependencies", () => {
  const log = [
    "FAIL src/a.test.ts",
    "TypeError: hono.newApi is not a function",
    "    at Object.<anonymous> (apps/api/src/index.test.ts:10:5)",
    "    at apps/api/src/index.ts:4:1",
    "Error: node_modules/jest/build/jest.js:1",
    "##[error]docs/TODO.md:2",
  ].join("\n");
  assert.deepEqual(pathsInLog(log).sort(), ["apps/api/src/index.test.ts", "apps/api/src/index.ts", "docs/TODO.md", "src/a.test.ts"]);
});

test("only paths the model may not edit are fed back", () => {
  const p = policy();
  const outside = outsideEditable(["apps/api/src/index.ts", "apps/api/src/index.test.ts", "src/a.test.ts", "docs/TODO.md", "apps/api/package.json"], p);
  assert.deepEqual(outside, ["apps/api/src/index.test.ts", "docs/TODO.md", "src/a.test.ts"]);
  assert.ok(!outside.some((path) => path === "apps/api/src/index.ts" || path === "apps/api/package.json"));
});

test("the repair prompt tells the model what an empty proposal must do next", () => {
  const prompt = promptFor("repair", { target: 341, head: "a".repeat(40), base: "b".repeat(40) });
  assert.match(prompt, /previous proposal changed nothing/);
  assert.match(prompt, /failing paths outside the editable list/);
  assert.match(prompt, /do not edit those files/);
});
