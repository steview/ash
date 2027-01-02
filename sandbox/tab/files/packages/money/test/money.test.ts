import { expect, test } from "vitest";
import { format, parse, split } from "../src/index";

test("shares add up to the bill, and differ by a penny at most", () => {
  expect(split(1000, 3)).toEqual([334, 333, 333]);
  expect(split(1200, 4)).toEqual([300, 300, 300, 300]);
  expect(split(0, 2)).toEqual([0, 0]);
});

test("a bill needs someone to pay it", () => {
  expect(() => split(1000, 0)).toThrow(RangeError);
  expect(() => split(-1, 2)).toThrow(RangeError);
});

test("amounts are shown in pounds", () => {
  expect(format(5)).toBe("£0.05");
  expect(format(1250)).toBe("£12.50");
});

test("only an amount can be typed", () => {
  expect(parse("12.5")).toBe(1250);
  expect(parse(" 40 ")).toBe(4000);
  for (const bad of ["", "-1", "1.234", "ten"]) expect(parse(bad)).toBeUndefined();
});
