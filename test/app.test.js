import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const DB = process.env.TEST_DATABASE_URL;
if (!DB) throw new Error("Set TEST_DATABASE_URL to an empty throwaway database.");
const SECRET = "test-secret-0123456789", PORT = 3987, BASE = `http://127.0.0.1:${PORT}`;
let proc, client, db;

const raw = (name, args = {}) => client.callTool({ name, arguments: args });
const call = async (name, args) => {
  const r = await raw(name, args);
  assert.ok(!r.isError, r.content[0].text);
  return JSON.parse(r.content[0].text);
};
const mistake = (n, extra = {}) => ({ kind: "mistake", category: "question-order", wrong: `Why he ${n}?`, correct: `Why did he ${n}?`, ...extra });
// Simulates days passing by moving all dates into the past.
const passDays = async (n) => {
  await db.query(`UPDATE items SET next_review = next_review - $1::int`, [n]);
  await db.query(`UPDATE attempts SET day = day - $1::int`, [n]);
};

before(async () => {
  db = new pg.Client({ connectionString: DB });
  await db.connect();
  proc = spawn("node", ["src/index.js"], { env: { ...process.env, DATABASE_URL: DB, MCP_SECRET: SECRET, PORT }, stdio: "inherit" });
  for (let i = 0; ; i++) {
    try { if ((await fetch(BASE)).ok) break; } catch {}
    if (i > 50) throw new Error("server did not start");
    await new Promise((r) => setTimeout(r, 100));
  }
  client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp/${SECRET}`)));
});
after(async () => { await client?.close(); proc?.kill(); await db?.end(); });
beforeEach(() => db.query(`TRUNCATE items, attempts RESTART IDENTITY`));

test("wrong secret is rejected; instructions and tools are served", async () => {
  assert.equal((await fetch(`${BASE}/mcp/nope`, { method: "POST" })).status, 404);
  assert.match(client.getInstructions(), /start_practice/);
  assert.equal((await client.listTools()).tools.length, 7);
});

test("empty or small collection gives a conversation, 3 due gives a drill", async () => {
  assert.equal((await call("start_practice")).mode, "conversation");
  await call("save_items", { items: [mistake("go"), mistake("run"), mistake("call")] });
  assert.equal((await call("start_practice")).items.length, 0);
  assert.equal((await call("start_practice", { force_drill: true })).mode, "drill");
  await passDays(1);
  const p = await call("start_practice");
  assert.equal(p.mode, "drill");
  assert.equal(p.items.length, 3);
});

test("repeats count up and come first", async () => {
  await call("save_items", { items: [mistake("go"), mistake("run")] });
  await call("save_items", { items: [mistake("RUN")] });
  const [r] = await call("save_items", { items: [{ existing_id: 2 }] });
  assert.equal(r.status, "repeated");
  assert.equal(r.item.times_made, 3);
  await passDays(1);
  assert.equal((await call("start_practice")).items[0].id, 2);
});

test("mastered after 3 right days; same-day repeats don't count; relapse resets", async () => {
  await call("save_items", { items: [mistake("go")] });
  const yes = () => call("record_answer", { item_id: 1, answer: "Why did he go?", correct: true });
  await passDays(1);
  assert.equal((await yes()).item.streak, 1);
  assert.equal((await yes()).item.streak, 1);
  await passDays(2);
  assert.equal((await yes()).item.streak, 2);
  await passDays(5);
  assert.equal((await yes()).item.mastered, true);
  const p = await call("get_progress");
  assert.equal(p.totals.mastered, 1);
  assert.equal(p.practice_days.length, 3);
  const [r] = await call("save_items", { items: [mistake("go")] });
  assert.equal(r.item.mastered, false);
  assert.equal(r.item.streak, 0);
});

test("wrong answer resets, and a later right one the same day doesn't undo it", async () => {
  await call("save_items", { items: [mistake("go")] });
  await call("record_answer", { item_id: 1, answer: "x", correct: true });
  await passDays(2);
  const w = await call("record_answer", { item_id: 1, answer: "Why he go?", correct: false });
  assert.equal(w.item.streak, 0);
  const r = await call("record_answer", { item_id: 1, answer: "Why did he go?", correct: true });
  assert.equal(r.item.streak, 0);
  assert.equal(r.item.next_review, w.item.next_review);
  assert.equal((await call("list_items", { item_id: 1 })).attempts.length, 3);
});

test("bad saves are all-or-nothing", async () => {
  assert.ok((await raw("save_items", { items: [mistake("go"), { kind: "mistake", correct: "x" }] })).isError);
  assert.ok((await raw("save_items", { items: [mistake("go"), { existing_id: 99 }] })).isError);
  assert.equal((await call("list_items")).total, 0);
  assert.ok((await raw("record_answer", { item_id: 99, answer: "x", correct: true })).isError);
});

test("search, update, delete", async () => {
  await call("save_items", { items: [mistake("go"), { kind: "vocabulary", correct: "skewer", explanation: "stick for grilling, 100% metal" }] });
  assert.equal((await call("list_items", { text: "SKEW" })).total, 1);
  assert.equal((await call("list_items", { text: "%" })).total, 1);
  assert.equal((await call("list_items", { kind: "mistake" })).total, 1);
  assert.equal((await call("update_item", { item_id: 2, example: "Use a skewer." })).updated.example, "Use a skewer.");
  assert.ok((await raw("delete_item", { item_id: 2 })).isError);
  await call("delete_item", { item_id: 2, confirm: true });
  assert.equal((await call("list_items")).total, 1);
});

test("list: filters, sorting and paging", async () => {
  await call("save_items", { items: [mistake("go"), mistake("run"), { kind: "vocabulary", correct: "witness", explanation: "testigo" }] });
  await call("save_items", { items: [{ existing_id: 1 }] });
  assert.equal((await call("list_items", { sort: "most_repeated" })).items[0].id, 1);
  assert.equal((await call("list_items", { sort: "alphabetical" })).items.at(-1).correct, "witness");
  assert.equal((await call("list_items", { due: true })).total, 0);
  assert.equal((await call("list_items", { category: "question-order", mastered: false })).total, 2);
  const page = await call("list_items", { limit: 1, offset: 1 });
  assert.equal(page.total, 3);
  assert.equal(page.showing, 1);
  await passDays(1);
  assert.equal((await call("list_items", { due: true, kind: "vocabulary" })).total, 1);
});
