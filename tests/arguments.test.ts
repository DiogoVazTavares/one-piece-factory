import { expect, test } from "bun:test";
import { parseArguments, UsageError } from "../src/arguments";

test("parses defaults and every supported run option", () => {
  expect(parseArguments(["run", "42"])).toEqual({
    kind: "run",
    issue: 42,
    verbose: false,
    restart: false,
    attribution: true,
  });
  expect(
    parseArguments(["run", "--verbose", "42", "--restart", "--no-attribution"]),
  ).toEqual({
    kind: "run",
    issue: 42,
    verbose: true,
    restart: true,
    attribution: false,
  });
});

test("parses model and effort overrides in separated and equals forms", () => {
  for (const flags of [
    ["--model", "GPT-5.2_test:fast", "--effort", "custom"],
    ["--model=GPT-5.2_test:fast", "--effort=custom"],
  ]) {
    for (const args of [
      ["run", "42", ...flags],
      ["run", ...flags, "42"],
    ]) {
      expect(parseArguments(args)).toMatchObject({
        kind: "run",
        issue: 42,
        model: "GPT-5.2_test:fast",
        effort: "custom",
      });
    }
  }
  expect(
    parseArguments(["run", "42", "--model", "a".repeat(100)]),
  ).toMatchObject({ model: "a".repeat(100) });
  expect(
    parseArguments(["run", "42", "--effort", "a".repeat(20)]),
  ).toMatchObject({ effort: "a".repeat(20) });
});

for (const flag of ["--model", "--effort"]) {
  for (const tail of [
    [],
    ["--verbose"],
    ["--effort=high"],
    ["-h"],
    ["--unknown"],
  ]) {
    test(`requires a value without consuming the next flag: ${flag} ${tail.join(" ")}`, () => {
      const parse = () => parseArguments(["run", "42", flag, ...tail]);
      expect(parse).toThrow(UsageError);
      expect(parse).toThrow(`Option '${flag}' requires a value.`);
    });
  }
  for (const values of [
    [flag, "high", `${flag}=low`],
    [`${flag}=high`, flag, "low"],
  ]) {
    test(`rejects repeated preference flags: ${values.join(" ")}`, () => {
      expect(() => parseArguments(["run", "42", ...values])).toThrow(
        `Option '${flag}' was supplied more than once.`,
      );
    });
  }
}

for (const [flag, values] of [
  ["--model", ["", "-x", ".model", "a b", "a/b", "a=b", "é", "a".repeat(101)]],
  ["--effort", ["", "-x", "High", "high1", "a b", "a=b", "a".repeat(21)]],
] as const) {
  for (const value of values) {
    test(`rejects invalid preference: ${flag}=${JSON.stringify(value)}`, () => {
      const parse = () => parseArguments(["run", "42", `${flag}=${value}`]);
      expect(parse).toThrow(UsageError);
      expect(parse).toThrow(flag);
    });
  }
}
