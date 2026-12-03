// How a number typed on the trend sheet is read (utils/trendSheet
// canonicalTyped / parseTyped). A comma-decimal keyboard types "12,5"; Indian
// grouping writes "1,23,456". Both must read right, and anything that could
// mean either is refused rather than guessed.

import { canonicalTyped, parseTyped } from "../utils/trendSheet";

describe("parseTyped reads", () => {
  it.each([
    ["12.5", 12.5],
    ["12", 12],
    ["12.", 12],
    [".5", 0.5],
    ["  53073.41 ", 53073.41],
    // A decimal comma: one comma, then one or two final digits.
    ["12,5", 12.5],
    ["12,50", 12.5],
    ["1234,5", 1234.5],
    ["0,75", 0.75],
    [",5", 0.5],
    // Digit grouping: always ends in three digits.
    ["12,345", 12345],
    ["1,234", 1234],
    ["1,23,456", 123456],
    ["12,34,567", 1234567],
    ["1,234,567", 1234567],
    ["1,234.5", 1234.5],
    ["53,073.41", 53073.41],
    ["1,00,000.50", 100000.5],
  ])("%j as %d", (typed, value) => {
    expect(parseTyped(typed)).toEqual({ state: "ok", value });
  });
});

describe("parseTyped refuses", () => {
  it.each([
    ["12,3456"], // neither a decimal comma nor grouping
    ["1,23,45"], // grouping that ends in two digits
    ["12,34.5"], // a two-digit last group before the point
    ["1.234,5"], // a comma after the decimal point
    ["1,2,3"],
    ["12,"],
    [","],
    ["."],
    ["1..2"],
    ["12.3.4"],
    ["12a"],
    ["1 234"],
    ["+5"],
  ])("%j", (typed) => {
    expect(parseTyped(typed).state).toBe("invalid");
  });
});

describe("parseTyped and minus signs", () => {
  it("refuses a minus sign unless the field allows one", () => {
    expect(parseTyped("-12,5").state).toBe("invalid");
  });

  it("reads a negative decimal comma where a minus sign is allowed", () => {
    expect(parseTyped("-12,5", true)).toEqual({ state: "ok", value: -12.5 });
  });

  it("reads the typographic minus sign where a minus sign is allowed", () => {
    expect(parseTyped("−1,234.5", true)).toEqual({ state: "ok", value: -1234.5 });
  });
});

describe("canonicalTyped", () => {
  it("keeps the decimals of a decimal comma", () => {
    expect(canonicalTyped("12,50")).toBe("12.50");
  });

  it("drops grouping commas", () => {
    expect(canonicalTyped("1,23,456.70")).toBe("123456.70");
  });

  it("is null for an empty field", () => {
    expect(canonicalTyped("  ")).toBeNull();
  });
});
