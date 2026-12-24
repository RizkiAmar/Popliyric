// Unit tests for the duet layout (overlapping lines). Run with: node --test tests/
// All text is invented.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { planDuets } = require(path.join(__dirname, "..", "popliyric.js"));

const line = (start, end, text = "word") => ({ start, end, text, words: [{ text, start, end }] });

test("shows single lines when nothing overlaps", () => {
  assert.deepEqual(planDuets([line(0, 1000), line(1000, 2000), line(2500, 3000)]), [null, null, null]);
});

test("puts the earlier line on the left and the newer one on the right", () => {
  const plan = planDuets([line(0, 4000), line(2000, 6000), line(6200, 8000)]);
  assert.deepEqual(plan, [null, { left: 0, right: 1 }, null], "and goes back to a single line afterwards");
});

test("ignores overlaps shorter than half a second", () => {
  assert.deepEqual(planDuets([line(0, 2400), line(2000, 4000)]), [null, null]);
  assert.deepEqual(planDuets([line(0, 2500), line(2000, 4000)])[1], { left: 0, right: 1 });
});

test("keeps a long line on screen next to a short interjection", () => {
  assert.deepEqual(planDuets([line(0, 5000), line(2000, 2300)])[1], { left: 0, right: 1 });
});

test("a third voice replaces the line that ends first and the other keeps its side", () => {
  // The left line ends first: the right one stays on the right.
  assert.deepEqual(planDuets([line(0, 3000), line(1000, 8000), line(3500, 6000)])[2], { left: 2, right: 1 });
  // The right line ends first: the left one stays on the left.
  assert.deepEqual(planDuets([line(0, 8000), line(1000, 3000), line(3500, 6000)])[2], { left: 0, right: 2 });
});

test("ends the duet when the next line overlaps neither voice", () => {
  assert.deepEqual(planDuets([line(0, 3000), line(1000, 4000), line(3800, 6000), line(5000, 7000)]), [
    null, { left: 0, right: 1 }, null, { left: 2, right: 3 }
  ]);
});

test("needs word timing on both lines", () => {
  const plain = { start: 0, end: 5000, text: "no words" };
  assert.deepEqual(planDuets([plain, line(1000, 3000)]), [null, null]);
  assert.deepEqual(planDuets([]), []);
});
