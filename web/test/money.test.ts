import assert from "node:assert/strict";
import { test } from "node:test";
import { age, amount, dollars, percent, price } from "../src/lib/money.ts";

type Row = [n: number | null | undefined, text: string];
const each = (format: (n: number | null | undefined) => string, rows: Row[]) => {
  for (const [n, text] of rows) assert.equal(format(n), text, `${format.name}(${n})`);
};
const NOTHING: Row[] = [
  [null, "-"],
  [undefined, "-"],
  [Number.NaN, "-"],
  [Number.POSITIVE_INFINITY, "-"],
];

test("dollars have three digits and the right unit on both sides of an edge", () => {
  each(dollars, [
    ...NOTHING,
    [0, "$0"],
    [1e-12, "<$0.01"],
    [0.0099, "<$0.01"],
    [0.01, "$0.01"],
    [0.9999, "$1.00"],
    [9.999, "$10.0"],
    [99.99, "$100"],
    [999.4, "$999"],
    [999.95, "$1.00K"],
    [1584, "$1.58K"],
    [9_999, "$10.0K"],
    [999_499, "$999K"],
    [999_950, "$1.00M"],
    [23_400_000, "$23.4M"],
    [1.5e12, "$1.50T"],
    [-0.005, "-<$0.01"],
    [-999.95, "-$1.00K"],
  ]);
});

test("amounts keep whole numbers whole and small ones readable", () => {
  each(amount, [...NOTHING, [0, "0"], [-0, "0"], [7, "7"], [999, "999"], [1000, "1.00K"], [999.95, "1.00K"], [0.0045, "0.0045"], [0.005, "0.005"], [1e-12, "<0.0001"], [-3, "-3"], [-0.0045, "-0.0045"], [999_950, "1.00M"]]);
});

test("a price shows four digits, and many zeros as a number", () => {
  each((n) => price(n), [
    ...NOTHING,
    [0, "$0"],
    [1e-12, "$0.0₁₁1"],
    [0.0000015841, "$0.0₅1584"],
    [0.00001584, "$0.0₄1584"],
    [0.0001584, "$0.0001584"],
    [0.9999, "$0.9999"],
    [0.99999, "$1.000"],
    [1.31185, "$1.312"],
    [59.19414, "$59.19"],
    [999.996, "$1,000"],
    [87_654.3, "$87,654"],
    [999_950, "$999,950"],
    [-0.5, "-$0.5"],
    [-0.99999, "-$1.000"],
  ]);
  assert.equal(price(0.0000001343, ""), "0.0₆1343");
});

test("percent carries a sign only if something moved", () => {
  each((n) => percent(n), [...NOTHING, [0, "0.00%"], [0.004, "0.00%"], [-0.004, "0.00%"], [12.34, "+12.3%"], [-4.049, "-4.05%"], [99.99, "+100%"], [999.95, "+1.00K%"], [3100, "+3.10K%"], [-100, "-100%"]]);
  assert.equal(percent(12.34, false), "12.3%");
  assert.equal(percent(-12.34, false), "-12.3%");
});

test("an age has one unit", () => {
  const day = 86_400;
  each((n) => age(n as number), [[0, "0s"], [-5, "0s"], [59.9, "59s"], [60, "1m"], [3_599, "59m"], [3_600, "1h"], [day - 1, "23h"], [day, "1d"], [59 * day, "59d"], [60 * day, "1mo"], [364 * day, "11mo"], [365 * day, "1y"], [1_937 * day, "5y"], [Number.NaN, "-"], [Number.POSITIVE_INFINITY, "-"]]);
});
