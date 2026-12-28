import test from "node:test";
import assert from "node:assert/strict";
import { githubClient } from "../src/github.mjs";

// Serves `state.body` under `state.etag` and answers 304 when the caller has it.
function server(state) {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, method: init.method, sent: init.headers["if-none-match"] });
    if (state.status) return new Response("nope", { status: state.status });
    if (init.headers["if-none-match"] === state.etag) return new Response(null, { status: 304 });
    return new Response(JSON.stringify(state.body), { headers: { etag: state.etag } });
  };
  return { calls, gh: githubClient("t", { fetcher, log: () => {} }) };
}

test("an unchanged read is conditional and returns the same data, unaffected by callers", async () => {
  const { calls, gh } = server({ etag: '"a"', body: [{ id: 1 }] });
  const first = await gh.paginate("/x");
  first[0].id = 99;
  assert.deepEqual(await gh.paginate("/x"), [{ id: 1 }]);
  assert.deepEqual(calls.map((c) => c.sent), [undefined, '"a"']);
});

test("a changed read returns the new data and its new etag is used next", async () => {
  const state = { etag: '"a"', body: { head: "old" } };
  const { calls, gh } = server(state);
  await gh.get("/x");
  Object.assign(state, { etag: '"b"', body: { head: "new" } });
  assert.deepEqual(await gh.get("/x"), { head: "new" });
  assert.deepEqual(await gh.get("/x"), { head: "new" });
  assert.deepEqual(calls.map((c) => c.sent), [undefined, '"a"', '"b"']);
});

test("reads of another path, raw reads and writes are never conditional", async () => {
  const { calls, gh } = server({ etag: '"a"', body: {} });
  await gh.get("/x");
  await gh.get("/y");
  await gh.get("/x", { accept: "application/vnd.github.v3.diff", raw: true });
  await gh.post("/x", { a: 1 });
  assert.deepEqual(calls.map((c) => c.sent), [undefined, undefined, undefined, undefined]);
});

test("an error after a cached read is thrown, not hidden by the cached data", async () => {
  const state = { etag: '"a"', body: {} };
  const { gh } = server(state);
  await gh.get("/x");
  state.status = 404;
  await assert.rejects(gh.get("/x"), (e) => e.status === 404);
});
