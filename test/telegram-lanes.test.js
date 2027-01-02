import { test } from "node:test";
import assert from "node:assert/strict";

const tg = await import("../telegram.js");
const tap = (data, id = 1) => ({ callback_query: { data, message: { message_id: id } } });
const text = (t) => ({ message: { text: t } });

test("a slow exit does not block the Positions button", async () => {
  const done = [];
  let release;
  tg.dispatch(tap("pos:xg:A", 1), () => new Promise((r) => { release = () => { done.push("exit"); r(); }; }));
  await tg.dispatch(tap("pos", 2), async () => { done.push("positions"); });
  assert.deepEqual(done, ["positions"], "Positions answered while the exit still runs");
  release();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(done, ["positions", "exit"]);
});

test("menu taps and typed replies keep their order", async () => {
  const order = [];
  const a = tg.dispatch(tap("rpc:add", 3), async () => { await new Promise((r) => setTimeout(r, 15)); order.push("prompt"); });
  const b = tg.dispatch(text("https://x"), async () => { order.push("reply"); });
  await Promise.all([a, b]);
  assert.deepEqual(order, ["prompt", "reply"]);
});

test("a slow action starts in order and a second tap on it waits for the first", async () => {
  const order = [];
  const first = tg.dispatch(tap("dep:go", 7), async () => { order.push("start1"); await new Promise((r) => setTimeout(r, 15)); order.push("end1"); });
  const second = tg.dispatch(tap("dep:go", 7), async () => { order.push("start2"); });
  await Promise.all([first, second]);
  assert.deepEqual(order, ["start1", "end1", "start2"]);
});

test("slow action list and failing handlers", async () => {
  for (const d of ["dep:go", "pos:xg:A", "pos:xsg:A", "pos:cg:A", "pos:cs:A", "pos:rpg:A", "flip:g:t:ba:A", "tok:go:sol"]) assert.ok(tg.isSlowAction(d), d);
  for (const d of ["pos", "pos:v:A", "pos:x:A", "dep:ok", "flip:m:A", "rpc:add"]) assert.ok(!tg.isSlowAction(d), d);
  await tg.dispatch(tap("pos", 9), async () => { throw new Error("boom"); });
  let ran = false;
  await tg.dispatch(tap("pos", 9), async () => { ran = true; });
  assert.ok(ran, "lane keeps going after an error");
});
