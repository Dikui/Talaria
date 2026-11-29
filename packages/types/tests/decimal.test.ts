/**
 * Contract tests for @talaria/types decimal.js financial arithmetic wrappers.
 * Provenance: Ticket 01, ADR-0001, docs/architecture.md §2 (zero native float).
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import {
  absDec,
  addDec,
  assertDecimalStr,
  cmpDec,
  divDec,
  maxDec,
  minDec,
  mulDec,
  roundToTick,
  subDec,
} from "../src/index.js";

describe("@talaria/types decimal arithmetic contracts", () => {
  it("assertDecimalStr accepts valid signed and fractional decimal strings", () => {
    expect(assertDecimalStr("0")).toBe("0");
    expect(assertDecimalStr("123.4500")).toBe("123.4500");
    expect(assertDecimalStr("-0.000125")).toBe("-0.000125");
    expect(assertDecimalStr("987654321012345.6789")).toBe("987654321012345.6789");
  });

  it("assertDecimalStr rejects invalid, non-finite, hex, or whitespace-padded strings", () => {
    for (const invalid of ["", "   ", "NaN", "Infinity", "-Infinity", "abc", "12.34.56", "0x10", "1e5", " 1.0 "]) {
      expect(() => assertDecimalStr(invalid)).toThrow();
    }
  });

  it("addDec and subDec avoid IEEE-754 binary floating-point drift", () => {
    expect(addDec(assertDecimalStr("0.1"), assertDecimalStr("0.2"))).toBe("0.3");
    expect(subDec(assertDecimalStr("1.0"), assertDecimalStr("0.9"))).toBe("0.1");
    expect(addDec(assertDecimalStr("50123.45678901"), assertDecimalStr("0.00000099"))).toBe("50123.45679");
  });

  it("mulDec and divDec preserve exact decimal precision and reject division by zero", () => {
    expect(mulDec(assertDecimalStr("1.005"), assertDecimalStr("100"))).toBe("100.5");
    expect(divDec(assertDecimalStr("1"), assertDecimalStr("8"))).toBe("0.125");
    expect(() => divDec(assertDecimalStr("10"), assertDecimalStr("0"))).toThrow();
    expect(() => divDec(assertDecimalStr("10"), assertDecimalStr("0.000"))).toThrow();
  });

  it("cmpDec, absDec, minDec, and maxDec operate accurately across scales", () => {
    const a = assertDecimalStr("100.0001");
    const b = assertDecimalStr("100.0002");
    const neg = assertDecimalStr("-42.5");

    expect(cmpDec(a, b)).toBe(-1);
    expect(cmpDec(b, a)).toBe(1);
    expect(cmpDec(assertDecimalStr("10.0"), assertDecimalStr("10.000"))).toBe(0);

    expect(absDec(neg)).toBe("42.5");
    expect(minDec(b, a, neg)).toBe("-42.5");
    expect(maxDec(neg, a, b)).toBe("100.0002");
  });

  it("roundToTick aligns prices and quantities to arbitrary decimal tick sizes", () => {
    expect(roundToTick(assertDecimalStr("50123.47"), assertDecimalStr("0.05"))).toBe("50123.45");
    expect(roundToTick(assertDecimalStr("50123.48"), assertDecimalStr("0.05"))).toBe("50123.5");
    expect(roundToTick(assertDecimalStr("12.3456"), assertDecimalStr("0.01"), "down")).toBe("12.34");
    expect(roundToTick(assertDecimalStr("12.341"), assertDecimalStr("0.01"), "up")).toBe("12.35");
    expect(() => roundToTick(assertDecimalStr("100"), assertDecimalStr("0"))).toThrow();
    expect(() => roundToTick(assertDecimalStr("100"), assertDecimalStr("-0.1"))).toThrow();
  });
});
