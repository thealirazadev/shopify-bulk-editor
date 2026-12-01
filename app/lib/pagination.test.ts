import { describe, expect, it } from "vitest";

import { parsePageParam } from "./pagination";

describe("parsePageParam", () => {
  it("returns page 1 when the parameter is missing", () => {
    expect(parsePageParam(null)).toBe(1);
    expect(parsePageParam(undefined)).toBe(1);
    expect(parsePageParam("")).toBe(1);
  });

  it("accepts a plain positive integer", () => {
    expect(parsePageParam("1")).toBe(1);
    expect(parsePageParam("7")).toBe(7);
    expect(parsePageParam(" 3 ")).toBe(3);
    expect(parsePageParam("007")).toBe(7);
    expect(parsePageParam("999999")).toBe(999999);
  });

  it("clamps zero up to the first page", () => {
    expect(parsePageParam("0")).toBe(1);
  });

  it("falls back to page 1 for anything but a plain integer", () => {
    for (const raw of ["abc", "NaN", "-2", "1.5", "1e3", "1e30", "Infinity", "0x10", "2abc"]) {
      expect(parsePageParam(raw)).toBe(1);
    }
  });

  it("falls back to page 1 past the six-digit bound", () => {
    expect(parsePageParam("1000000")).toBe(1);
    expect(parsePageParam("99999999999999999999")).toBe(1);
  });

  it("always yields an offset Prisma accepts", () => {
    for (const raw of ["abc", "1.5", "1e30", "-1", "0", "42", "999999"]) {
      const skip = (parsePageParam(raw) - 1) * 50;
      expect(Number.isSafeInteger(skip)).toBe(true);
      expect(skip).toBeGreaterThanOrEqual(0);
    }
  });
});
