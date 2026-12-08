import { describe, expect, it } from "vitest";

import {
  applyTagOp,
  computeItem,
  currencyDecimals,
  resolveTagChange,
  roundHalfUp,
  roundHalfUp2,
  validateEditSet,
} from "./edit-set";
import type { EditSet, ProductState } from "./edit-set";

function state(overrides: Partial<ProductState> = {}): ProductState {
  return {
    status: "ACTIVE",
    tags: ["sale"],
    variants: [{ id: "gid://shopify/ProductVariant/1", price: "10.00" }],
    metafield: null,
    ...overrides,
  };
}

function set(operations: EditSet["operations"]): EditSet {
  return { operations };
}

describe("validateEditSet", () => {
  it("accepts a valid multi-field edit set", () => {
    const result = validateEditSet({
      operations: [
        { field: "price", op: "adjust_percent", value: "10" },
        { field: "status", op: "set", value: "DRAFT" },
        { field: "tags", op: "add", value: "clearance" },
        {
          field: "metafield",
          op: "set",
          namespace: "custom",
          key: "badge",
          type: "single_line_text_field",
          value: "New",
        },
      ],
    });
    expect(result.valid).toBe(true);
  });

  it("rejects an empty or oversized operation list", () => {
    expect(validateEditSet({ operations: [] }).valid).toBe(false);
    const five = Array.from({ length: 5 }, () => ({ field: "tags", op: "add", value: "x" }));
    expect(validateEditSet({ operations: five }).valid).toBe(false);
  });

  it("rejects a non-object or missing operations", () => {
    expect(validateEditSet(null).valid).toBe(false);
    expect(validateEditSet({}).valid).toBe(false);
  });

  it("rejects more than one operation per field", () => {
    const result = validateEditSet({
      operations: [
        { field: "price", op: "set", value: "1" },
        { field: "price", op: "adjust_percent", value: "10" },
      ],
    });
    expect(result.valid).toBe(false);
  });

  it("enforces the percent adjustment range", () => {
    expect(
      validateEditSet({ operations: [{ field: "price", op: "adjust_percent", value: "1500" }] })
        .valid,
    ).toBe(false);
    expect(
      validateEditSet({ operations: [{ field: "price", op: "adjust_percent", value: "-99" }] })
        .valid,
    ).toBe(true);
    expect(
      validateEditSet({ operations: [{ field: "price", op: "adjust_percent", value: "-100" }] })
        .valid,
    ).toBe(false);
  });

  it("rejects a negative price set and a non-numeric price", () => {
    expect(
      validateEditSet({ operations: [{ field: "price", op: "set", value: "-1" }] }).valid,
    ).toBe(false);
    expect(
      validateEditSet({ operations: [{ field: "price", op: "set", value: "abc" }] }).valid,
    ).toBe(false);
  });

  it("allows a negative adjust_amount (negative result flagged later at staging)", () => {
    expect(
      validateEditSet({ operations: [{ field: "price", op: "adjust_amount", value: "-5" }] }).valid,
    ).toBe(true);
  });

  it("validates status values", () => {
    expect(
      validateEditSet({ operations: [{ field: "status", op: "set", value: "SOLD" }] }).valid,
    ).toBe(false);
    expect(
      validateEditSet({ operations: [{ field: "status", op: "set", value: "ARCHIVED" }] }).valid,
    ).toBe(true);
  });

  it("rejects tags with commas or bad length", () => {
    expect(
      validateEditSet({ operations: [{ field: "tags", op: "add", value: "a,b" }] }).valid,
    ).toBe(false);
    expect(validateEditSet({ operations: [{ field: "tags", op: "add", value: "" }] }).valid).toBe(
      false,
    );
    expect(
      validateEditSet({ operations: [{ field: "tags", op: "remove", value: "sale" }] }).valid,
    ).toBe(true);
  });

  it("validates metafield namespace, key, type, and value", () => {
    const base = { field: "metafield", op: "set", namespace: "custom", key: "badge" };
    expect(
      validateEditSet({ operations: [{ ...base, type: "number_integer", value: "12" }] }).valid,
    ).toBe(true);
    expect(
      validateEditSet({ operations: [{ ...base, type: "number_integer", value: "1.5" }] }).valid,
    ).toBe(false);
    expect(
      validateEditSet({ operations: [{ ...base, type: "boolean", value: "yes" }] }).valid,
    ).toBe(false);
    expect(
      validateEditSet({ operations: [{ ...base, type: "boolean", value: "true" }] }).valid,
    ).toBe(true);
    expect(
      validateEditSet({ operations: [{ ...base, key: "x", type: "number_decimal", value: "1.5" }] })
        .valid,
    ).toBe(false);
  });
});

describe("roundHalfUp2", () => {
  it("rounds half up to two decimals", () => {
    expect(roundHalfUp2(10.005)).toBe(10.01);
    expect(roundHalfUp2(21.989)).toBe(21.99);
    expect(roundHalfUp2(10)).toBe(10);
    expect(roundHalfUp2(0)).toBe(0);
  });
});

describe("currencyDecimals", () => {
  it("uses the ISO 4217 minor units of the shop currency", () => {
    expect(currencyDecimals("USD")).toBe(2);
    expect(currencyDecimals("JPY")).toBe(0);
    expect(currencyDecimals("KWD")).toBe(3);
  });

  it("falls back to two decimals when the currency is unknown or missing", () => {
    expect(currencyDecimals(null)).toBe(2);
    expect(currencyDecimals(undefined)).toBe(2);
    expect(currencyDecimals("")).toBe(2);
    expect(currencyDecimals("NOT-A-CODE")).toBe(2);
  });
});

describe("roundHalfUp", () => {
  it("rounds half away from zero to the given decimals", () => {
    expect(roundHalfUp(1357.5, 0)).toBe(1358);
    expect(roundHalfUp(1357.4, 0)).toBe(1357);
    expect(roundHalfUp(1.2345, 3)).toBe(1.235);
    expect(roundHalfUp(10.005, 2)).toBe(10.01);
  });
});

describe("computeItem price math in the shop currency", () => {
  it("rounds to whole units for a zero-decimal currency (JPY)", () => {
    const yen = state({ variants: [{ id: "gid://shopify/ProductVariant/1", price: "1234.0" }] });
    const result = computeItem(
      yen,
      set([{ field: "price", op: "adjust_percent", value: "10" }]),
      0,
    );
    expect(result.status).toBe("pending");
    expect(result.after.variants).toEqual([
      { id: "gid://shopify/ProductVariant/1", price: "1357" },
    ]);
  });

  it("treats a zero-decimal price that rounds to the live one as unchanged", () => {
    const yen = state({ variants: [{ id: "gid://shopify/ProductVariant/1", price: "1000.0" }] });
    const result = computeItem(
      yen,
      set([{ field: "price", op: "adjust_amount", value: "0.4" }]),
      0,
    );
    expect(result.status).toBe("skipped_unchanged");
  });

  it("keeps three decimals for a three-decimal currency (KWD)", () => {
    const dinar = state({ variants: [{ id: "gid://shopify/ProductVariant/1", price: "1.235" }] });
    const result = computeItem(
      dinar,
      set([{ field: "price", op: "adjust_percent", value: "10" }]),
      3,
    );
    expect(result.after.variants).toEqual([
      { id: "gid://shopify/ProductVariant/1", price: "1.359" },
    ]);
  });
});

describe("computeItem price math", () => {
  it("resolves a percent adjustment to an absolute 2-decimal price", () => {
    const result = computeItem(
      state(),
      set([{ field: "price", op: "adjust_percent", value: "10" }]),
    );
    expect(result.status).toBe("pending");
    expect(result.after.variants).toEqual([
      { id: "gid://shopify/ProductVariant/1", price: "11.00" },
    ]);
    expect(result.before.variants).toEqual([
      { id: "gid://shopify/ProductVariant/1", price: "10.00" },
    ]);
  });

  it("resolves a fixed amount and a set", () => {
    expect(
      computeItem(state(), set([{ field: "price", op: "adjust_amount", value: "2.5" }])).after
        .variants,
    ).toEqual([{ id: "gid://shopify/ProductVariant/1", price: "12.50" }]);
    expect(
      computeItem(state(), set([{ field: "price", op: "set", value: "9" }])).after.variants,
    ).toEqual([{ id: "gid://shopify/ProductVariant/1", price: "9.00" }]);
  });

  it("flags a negative resulting price as invalid", () => {
    const result = computeItem(
      state(),
      set([{ field: "price", op: "adjust_amount", value: "-15" }]),
    );
    expect(result.status).toBe("invalid");
    expect(result.message).toContain("negative");
  });

  it("marks an unchanged price edit skipped_unchanged", () => {
    const result = computeItem(state(), set([{ field: "price", op: "set", value: "10" }]));
    expect(result.status).toBe("skipped_unchanged");
  });

  it("adjusts every variant of a multi-variant product", () => {
    const multi = state({
      variants: [
        { id: "gid://shopify/ProductVariant/1", price: "10.00" },
        { id: "gid://shopify/ProductVariant/2", price: "20.00" },
      ],
    });
    const result = computeItem(multi, set([{ field: "price", op: "adjust_percent", value: "10" }]));
    expect(result.status).toBe("pending");
    expect(result.after.variants).toEqual([
      { id: "gid://shopify/ProductVariant/1", price: "11.00" },
      { id: "gid://shopify/ProductVariant/2", price: "22.00" },
    ]);
  });

  it("flags the whole item invalid when any one variant would go negative", () => {
    const multi = state({
      variants: [
        { id: "gid://shopify/ProductVariant/1", price: "10.00" },
        { id: "gid://shopify/ProductVariant/2", price: "20.00" },
      ],
    });
    const result = computeItem(multi, set([{ field: "price", op: "adjust_amount", value: "-15" }]));
    expect(result.status).toBe("invalid");
    expect(result.message).toContain("negative");
  });
});

describe("computeItem combined operations", () => {
  it("stays pending when one op is a no-op but another changes", () => {
    // status is already ACTIVE (no change) but the added tag is new (changes).
    const result = computeItem(
      state(),
      set([
        { field: "status", op: "set", value: "ACTIVE" },
        { field: "tags", op: "add", value: "clearance" },
      ]),
    );
    expect(result.status).toBe("pending");
  });

  it("is skipped_unchanged only when every op is a no-op", () => {
    // status already ACTIVE and the tag "sale" is already present.
    const result = computeItem(
      state(),
      set([
        { field: "status", op: "set", value: "ACTIVE" },
        { field: "tags", op: "add", value: "sale" },
      ]),
    );
    expect(result.status).toBe("skipped_unchanged");
  });
});

describe("computeItem tags", () => {
  it("adds a new tag and records the delta", () => {
    const result = computeItem(state(), set([{ field: "tags", op: "add", value: "clearance" }]));
    expect(result.status).toBe("pending");
    expect(result.after.tags).toEqual({ list: ["sale", "clearance"], delta: ["clearance"] });
  });

  it("skips adding an existing tag as unchanged", () => {
    const result = computeItem(state(), set([{ field: "tags", op: "add", value: "sale" }]));
    expect(result.status).toBe("skipped_unchanged");
    expect(result.after.tags?.delta).toEqual([]);
  });

  it("removes a present tag and skips an absent removal", () => {
    expect(applyTagOp(["sale", "new"], "remove", "sale")).toEqual({
      list: ["new"],
      delta: ["sale"],
    });
    expect(applyTagOp(["new"], "remove", "sale")).toEqual({ list: ["new"], delta: [] });
  });
});

describe("computeItem status and metafield", () => {
  it("computes a status change and its before value", () => {
    const result = computeItem(state(), set([{ field: "status", op: "set", value: "DRAFT" }]));
    expect(result.status).toBe("pending");
    expect(result.before.status).toBe("ACTIVE");
    expect(result.after.status).toBe("DRAFT");
  });

  it("captures the prior metafield value (null when absent)", () => {
    const result = computeItem(
      state(),
      set([
        {
          field: "metafield",
          op: "set",
          namespace: "custom",
          key: "badge",
          type: "single_line_text_field",
          value: "New",
        },
      ]),
    );
    expect(result.before.metafield?.value).toBeNull();
    expect(result.after.metafield?.value).toBe("New");
  });
});

describe("resolveTagChange", () => {
  it("keeps a planned add when the live product still lacks the tag", () => {
    const change = resolveTagChange(
      { list: ["summer"], delta: ["sale"] },
      { list: ["summer", "sale"], delta: ["sale"] },
      ["summer", "vip"],
    );
    expect(change.add).toEqual(["sale"]);
    expect(change.remove).toEqual([]);
    expect(change.before).toEqual({ list: ["summer", "vip"], delta: ["sale"], resolved: true });
    expect(change.after).toEqual({
      list: ["summer", "vip", "sale"],
      delta: ["sale"],
      resolved: true,
    });
  });

  it("drops a planned add that is already live", () => {
    const change = resolveTagChange(
      { list: [], delta: ["sale"] },
      { list: ["sale"], delta: ["sale"] },
      ["sale"],
    );
    expect(change.add).toEqual([]);
    expect(change.after.list).toEqual(["sale"]);
    expect(change.after.delta).toEqual([]);
  });

  it("drops a planned remove whose tag is already gone", () => {
    const change = resolveTagChange(
      { list: ["old"], delta: ["old"] },
      { list: [], delta: ["old"] },
      ["new"],
    );
    expect(change.remove).toEqual([]);
    expect(change.before.list).toEqual(["new"]);
    expect(change.after.list).toEqual(["new"]);
  });

  it("resolves an import's absolute list as a diff, keeping tags added since staging", () => {
    // Imports store delta [] and the file's full list as the after-value.
    const change = resolveTagChange(
      { list: ["a", "b"], delta: [] },
      { list: ["b", "c"], delta: [] },
      ["a", "b", "late"],
    );
    expect(change.add).toEqual(["c"]);
    expect(change.remove).toEqual(["a"]);
    expect(change.after.list).toEqual(["b", "late", "c"]);
    expect(change.before.delta).toEqual(["c", "a"]);
  });
});
