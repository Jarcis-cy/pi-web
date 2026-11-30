import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Script } from "node:vm";
import ts from "typescript";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" } });
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { default: Page } = await jiti.import("./page.tsx");

test("pairing page renders a labelled form and a way back to chat", () => {
  const html = renderToStaticMarkup(React.createElement(Page));
  assert.match(html, /for="pair-code"/);
  assert.match(html, /<input\b(?=[^>]*\bid="pair-code")(?=[^>]*\btype="password")[^>]*>/);
  assert.match(html, /href="\/"/);
});

test("pair form posts the code, handles failure, and clears it on success", async () => {
  const source = ts.createSourceFile("page.tsx", readFileSync(new URL("./page.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function find(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "pair") return node;
    return ts.forEachChild(node, find);
  }
  const code = ts.transpileModule(`(${find(source).getText(source)})`, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
  for (const status of [200, 403, 503]) {
    const states = { status: [], code: [], pending: [] };
    let request;
    const pair = new Script(code).runInNewContext({
      code: "  sample-code  ", pending: false,
      setStatus: (v) => states.status.push(v), setCode: (v) => states.code.push(v), setPending: (v) => states.pending.push(v),
      fetch: async (url, options) => { request = { url, options }; return new Response(JSON.stringify({ ok: status === 200 }), { status }); },
    });
    await pair({ preventDefault() {} });
    assert.equal(request.url, "/api/human-input/pair");
    assert.equal(request.options.method, "POST");
    assert.deepEqual(JSON.parse(request.options.body), { code: "sample-code" });
    assert.deepEqual(states.pending, [true, false]);
    assert.match(states.status.at(-1), status === 200 ? /complete/i : /failed.*chat remains available/i);
    assert.deepEqual(states.code, status === 200 ? [""] : []);
  }
});
