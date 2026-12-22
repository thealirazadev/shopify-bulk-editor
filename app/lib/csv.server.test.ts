import { parse } from "csv-parse/sync";
import { describe, expect, it } from "vitest";

import {
  decodeCsvUpload,
  escapeCsvCell,
  jsonlToCsv,
  parseImportCsv,
  unescapeCsvCell,
} from "./csv.server";

describe("escapeCsvCell", () => {
  it("prefixes cells that could be read as a formula", () => {
    expect(escapeCsvCell("=SUM(A1)")).toBe("'=SUM(A1)");
    expect(escapeCsvCell("+1")).toBe("'+1");
    expect(escapeCsvCell("-1")).toBe("'-1");
    expect(escapeCsvCell("@x")).toBe("'@x");
  });

  it("prefixes cells that begin with a tab or carriage return", () => {
    expect(escapeCsvCell("\t=SUM(A1)")).toBe("'\t=SUM(A1)");
    expect(escapeCsvCell("\r=SUM(A1)")).toBe("'\r=SUM(A1)");
  });

  it("leaves ordinary cells untouched", () => {
    expect(escapeCsvCell("Blue Shirt")).toBe("Blue Shirt");
    expect(escapeCsvCell("10.00")).toBe("10.00");
  });
});

describe("unescapeCsvCell", () => {
  it("removes exactly the quote that escapeCsvCell adds", () => {
    for (const value of [
      "=SUM(A1)",
      "+1",
      "-20%",
      "@x",
      "\t=x",
      "\r=x",
      "Blue Shirt",
      "10.00",
      "",
    ]) {
      expect(unescapeCsvCell(escapeCsvCell(value))).toBe(value);
    }
  });

  it("keeps a leading quote that is not followed by a trigger", () => {
    expect(unescapeCsvCell("'quoted'")).toBe("'quoted'");
    expect(unescapeCsvCell("Sam's")).toBe("Sam's");
  });
});

describe("jsonlToCsv", () => {
  const jsonl = [
    JSON.stringify({
      id: "gid://shopify/Product/1",
      title: "Blue Shirt",
      handle: "blue-shirt",
      vendor: "Acme",
      status: "ACTIVE",
      tags: ["sale", "summer"],
    }),
    JSON.stringify({
      id: "gid://shopify/ProductVariant/11",
      title: "Small",
      price: "10.00",
      __parentId: "gid://shopify/Product/1",
    }),
    JSON.stringify({
      id: "gid://shopify/ProductVariant/12",
      title: "Large",
      price: "14.00",
      __parentId: "gid://shopify/Product/1",
    }),
  ].join("\n");

  it("emits one row per variant joined to its product", () => {
    const rows = parse(jsonlToCsv(jsonl), { bom: true, columns: true }) as Record<string, string>[];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      product_id: "gid://shopify/Product/1",
      variant_id: "gid://shopify/ProductVariant/11",
      handle: "blue-shirt",
      product_title: "Blue Shirt",
      variant_title: "Small",
      vendor: "Acme",
      status: "ACTIVE",
      tags: "sale, summer",
      price: "10.00",
    });
    expect(rows[1].variant_id).toBe("gid://shopify/ProductVariant/12");
  });

  it("starts with a UTF-8 BOM so spreadsheets read it as UTF-8", () => {
    expect(jsonlToCsv(jsonl).startsWith("\uFEFFproduct_id,")).toBe(true);
  });

  it("escapes a product title that starts with an equals sign", () => {
    const injected = [
      JSON.stringify({ id: "gid://shopify/Product/2", title: "=cmd()", tags: [] }),
      JSON.stringify({
        id: "gid://shopify/ProductVariant/21",
        price: "1.00",
        __parentId: "gid://shopify/Product/2",
      }),
    ].join("\n");
    const rows = parse(jsonlToCsv(injected), { bom: true, columns: true }) as Record<
      string,
      string
    >[];
    expect(rows[0].product_title).toBe("'=cmd()");
  });
});

describe("decodeCsvUpload", () => {
  it("decodes UTF-8 and drops a leading BOM", () => {
    const bytes = new TextEncoder().encode("\uFEFFtags\nCaf\u00e9");
    expect(decodeCsvUpload(bytes)).toBe("tags\nCaf\u00e9");
  });

  it("refuses bytes that are not UTF-8 instead of replacing them", () => {
    // "Caf\u00e9" as Windows-1252: 0xE9 alone is not valid UTF-8.
    expect(decodeCsvUpload(new Uint8Array([0x43, 0x61, 0x66, 0xe9]))).toBeNull();
  });
});

describe("parseImportCsv", () => {
  const header = "product_id,variant_id,product_title,status,tags,price";

  it("re-imports an exported file without changing escaped values", () => {
    const exported = jsonlToCsv(
      [
        JSON.stringify({
          id: "gid://shopify/Product/3",
          title: "-Clearance",
          status: "ACTIVE",
          tags: ["-20%", "summer"],
        }),
        JSON.stringify({
          id: "gid://shopify/ProductVariant/31",
          price: "9.50",
          __parentId: "gid://shopify/Product/3",
        }),
      ].join("\n"),
    );

    // The export guards the cells, so the file itself carries the quote.
    expect(exported).toContain("'-20%, summer");

    const result = parseImportCsv(exported);
    expect(result.ok).toBe(true);
    expect(result.invalidRows).toEqual([]);
    expect(result.products).toEqual([
      {
        productGid: "gid://shopify/Product/3",
        productTitle: "-Clearance",
        variants: [{ variantId: "gid://shopify/ProductVariant/31", price: "9.50" }],
        status: "ACTIVE",
        tags: ["-20%", "summer"],
        firstRow: 1,
      },
    ]);
  });

  it("rejects a file missing required columns", () => {
    const result = parseImportCsv("handle,price\nx,1.00");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("required");
  });

  it("rejects a file with no data rows", () => {
    expect(parseImportCsv(header).ok).toBe(false);
  });

  it("rejects a file whose only columns are the required identifiers", () => {
    const csv = [
      "product_id,variant_id",
      "gid://shopify/Product/1,gid://shopify/ProductVariant/11",
    ].join("\n");
    const result = parseImportCsv(csv);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("no editable columns");
  });

  it("treats an empty or whitespace-only file as empty", () => {
    expect(parseImportCsv("").error).toContain("empty");
    expect(parseImportCsv("   \n  \n").error).toContain("empty");
  });

  it("ignores a UTF-8 BOM on the header row", () => {
    const bom = "\uFEFF";
    const csv = [
      `${bom}${header}`,
      "gid://shopify/Product/1,gid://shopify/ProductVariant/11,Shirt,ACTIVE,sale,10.00",
    ].join("\n");
    const result = parseImportCsv(csv);
    expect(result.ok).toBe(true);
    expect(result.unknownColumns).toEqual([]);
    expect(result.products).toHaveLength(1);
  });

  it("parses carriage-return-only line endings", () => {
    const csv = [
      header,
      "gid://shopify/Product/1,gid://shopify/ProductVariant/11,Shirt,ACTIVE,sale,10.00",
      "gid://shopify/Product/2,gid://shopify/ProductVariant/21,Hat,ACTIVE,sale,12.00",
    ].join("\r");
    const result = parseImportCsv(csv);
    expect(result.ok).toBe(true);
    expect(result.products).toHaveLength(2);
    expect(result.invalidRows).toHaveLength(0);
  });

  it("aggregates variant rows into one product and validates good rows", () => {
    const csv = [
      header,
      'gid://shopify/Product/1,gid://shopify/ProductVariant/11,Shirt,ACTIVE,"sale, new",10.00',
      'gid://shopify/Product/1,gid://shopify/ProductVariant/12,Shirt,ACTIVE,"sale, new",14.00',
    ].join("\n");
    const result = parseImportCsv(csv);
    expect(result.ok).toBe(true);
    expect(result.products).toHaveLength(1);
    expect(result.products[0].variants).toHaveLength(2);
    expect(result.products[0].tags).toEqual(["sale", "new"]);
    expect(result.invalidRows).toHaveLength(0);
  });

  it("reports a malformed price with row and column, keeping other rows valid", () => {
    const csv = [
      header,
      "gid://shopify/Product/1,gid://shopify/ProductVariant/11,Shirt,ACTIVE,sale,10.00",
      "gid://shopify/Product/2,gid://shopify/ProductVariant/21,Hat,ACTIVE,sale,1O.OO",
    ].join("\n");
    const result = parseImportCsv(csv);
    expect(result.products).toHaveLength(1);
    expect(result.invalidRows).toHaveLength(1);
    expect(result.invalidRows[0]).toMatchObject({ csvRow: 2 });
    expect(result.invalidRows[0].message).toContain("row 2, column price");
  });

  it("rejects a price with more than two decimal places", () => {
    const csv = [
      header,
      "gid://shopify/Product/1,gid://shopify/ProductVariant/11,Shirt,ACTIVE,sale,10.999",
    ].join("\n");
    const result = parseImportCsv(csv);
    expect(result.products).toHaveLength(0);
    expect(result.invalidRows[0].message).toContain("more than two decimal places");
  });

  it("accepts one- and two-decimal prices", () => {
    const csv = [
      header,
      "gid://shopify/Product/1,gid://shopify/ProductVariant/11,Shirt,ACTIVE,sale,10.5",
      "gid://shopify/Product/2,gid://shopify/ProductVariant/21,Hat,ACTIVE,sale,10",
    ].join("\n");
    const result = parseImportCsv(csv);
    expect(result.invalidRows).toHaveLength(0);
    expect(result.products.map((product) => product.variants[0].price)).toEqual(["10.5", "10"]);
  });

  it("reports an invalid status", () => {
    const csv = [
      header,
      "gid://shopify/Product/1,gid://shopify/ProductVariant/11,Shirt,SOLD,sale,10.00",
    ].join("\n");
    const result = parseImportCsv(csv);
    expect(result.invalidRows[0].message).toContain("row 1, column status");
  });

  it("flags a product-level conflict on the later row", () => {
    const csv = [
      header,
      "gid://shopify/Product/1,gid://shopify/ProductVariant/11,Shirt,ACTIVE,sale,10.00",
      "gid://shopify/Product/1,gid://shopify/ProductVariant/12,Shirt,DRAFT,sale,14.00",
    ].join("\n");
    const result = parseImportCsv(csv);
    expect(result.invalidRows[0].message).toContain("conflicts with row 1");
  });

  it("rejects a file with a duplicated known column", () => {
    const csv = [
      "product_id,variant_id,price,price",
      "gid://shopify/Product/1,gid://shopify/ProductVariant/11,10.00,20.00",
    ].join("\n");
    const result = parseImportCsv(csv);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("Duplicate column");
    expect(result.error).toContain("price");
  });

  it("reports unknown columns as a warning", () => {
    const csv = [
      "product_id,variant_id,price,color",
      "gid://shopify/Product/1,gid://shopify/ProductVariant/11,10.00,blue",
    ].join("\n");
    const result = parseImportCsv(csv);
    expect(result.unknownColumns).toEqual(["color"]);
  });

  it("treats an empty tags cell as a clear-all, distinct from an absent tags column", () => {
    const cleared = parseImportCsv(
      [
        "product_id,variant_id,tags",
        "gid://shopify/Product/1,gid://shopify/ProductVariant/11,",
      ].join("\n"),
    );
    // Tags column present but empty means "replace tags with nothing".
    expect(cleared.products[0].tags).toEqual([]);

    const untouched = parseImportCsv(
      [
        "product_id,variant_id,price",
        "gid://shopify/Product/1,gid://shopify/ProductVariant/11,10.00",
      ].join("\n"),
    );
    // No tags column at all means "leave tags as they are".
    expect(untouched.products[0].tags).toBeNull();
  });

  it("carries a product-level-only change with no variant price row", () => {
    const result = parseImportCsv(
      [
        "product_id,variant_id,status",
        "gid://shopify/Product/1,gid://shopify/ProductVariant/11,DRAFT",
      ].join("\n"),
    );
    expect(result.ok).toBe(true);
    expect(result.products[0].variants).toEqual([]);
    expect(result.products[0].status).toBe("DRAFT");
  });

  it("lets a later row fill a product-level status the first row left blank", () => {
    const result = parseImportCsv(
      [
        "product_id,variant_id,status,price",
        "gid://shopify/Product/1,gid://shopify/ProductVariant/11,,10.00",
        "gid://shopify/Product/1,gid://shopify/ProductVariant/12,ACTIVE,12.00",
      ].join("\n"),
    );
    expect(result.invalidRows).toHaveLength(0);
    expect(result.products).toHaveLength(1);
    expect(result.products[0].status).toBe("ACTIVE");
    expect(result.products[0].variants).toHaveLength(2);
  });

  it("rejects ids that are not product and variant GIDs, row by row", () => {
    const csv = [
      header,
      "123,gid://shopify/ProductVariant/11,Shirt,ACTIVE,sale,10.00",
      "gid://shopify/ProductVariant/21,gid://shopify/ProductVariant/21,Hat,ACTIVE,sale,10.00",
      "gid://shopify/Product/3,33,Cap,ACTIVE,sale,10.00",
      "gid://shopify/Product/4,gid://shopify/ProductVariant/41,Scarf,ACTIVE,sale,10.00",
    ].join("\n");
    const result = parseImportCsv(csv);
    expect(result.ok).toBe(true);
    expect(result.products.map((product) => product.productGid)).toEqual([
      "gid://shopify/Product/4",
    ]);
    expect(result.invalidRows.map((row) => row.message)).toEqual([
      'row 1, column product_id: "123" is not a product ID like gid://shopify/Product/123',
      'row 2, column product_id: "gid://shopify/ProductVariant/21" is not a product ID like gid://shopify/Product/123',
      'row 3, column variant_id: "33" is not a variant ID like gid://shopify/ProductVariant/123',
    ]);
  });

  it("collapses a repeated variant row that agrees with the first", () => {
    const csv = [
      header,
      "gid://shopify/Product/1,gid://shopify/ProductVariant/11,Shirt,ACTIVE,sale,10.00",
      "gid://shopify/Product/1,gid://shopify/ProductVariant/11,Shirt,ACTIVE,sale,10.00",
    ].join("\n");
    const result = parseImportCsv(csv);
    expect(result.invalidRows).toHaveLength(0);
    expect(result.products[0].variants).toEqual([
      { variantId: "gid://shopify/ProductVariant/11", price: "10.00" },
    ]);
  });

  it("flags a repeated variant with a different price on the later row", () => {
    const csv = [
      header,
      "gid://shopify/Product/1,gid://shopify/ProductVariant/11,Shirt,ACTIVE,sale,10.00",
      "gid://shopify/Product/1,gid://shopify/ProductVariant/12,Shirt,ACTIVE,sale,11.00",
      "gid://shopify/Product/1,gid://shopify/ProductVariant/11,Shirt,ACTIVE,sale,12.00",
    ].join("\n");
    const result = parseImportCsv(csv);
    expect(result.invalidRows).toHaveLength(1);
    expect(result.invalidRows[0]).toMatchObject({
      csvRow: 3,
      message: "row 3, column price: conflicts with row 1",
    });
    expect(result.products[0].variants.map((variant) => variant.price)).toEqual(["10.00", "11.00"]);
  });

  it("takes a repeated variant's price when the first row left it blank", () => {
    const csv = [
      header,
      "gid://shopify/Product/1,gid://shopify/ProductVariant/11,Shirt,ACTIVE,sale,",
      "gid://shopify/Product/1,gid://shopify/ProductVariant/11,Shirt,ACTIVE,sale,12.00",
      "gid://shopify/Product/1,gid://shopify/ProductVariant/11,Shirt,ACTIVE,sale,13.00",
    ].join("\n");
    const result = parseImportCsv(csv);
    expect(result.products[0].variants).toEqual([
      { variantId: "gid://shopify/ProductVariant/11", price: "12.00" },
    ]);
    expect(result.invalidRows[0].message).toBe("row 3, column price: conflicts with row 1");
  });

  it("flags a variant listed under two different products", () => {
    const csv = [
      header,
      "gid://shopify/Product/1,gid://shopify/ProductVariant/11,Shirt,ACTIVE,sale,10.00",
      "gid://shopify/Product/2,gid://shopify/ProductVariant/11,Hat,ACTIVE,sale,10.00",
    ].join("\n");
    const result = parseImportCsv(csv);
    expect(result.products).toHaveLength(1);
    expect(result.invalidRows[0].message).toBe(
      "row 2, column product_id: variant is listed under another product in row 1",
    );
  });

  it("compares product tags as a set and drops repeated tags", () => {
    const csv = [
      header,
      'gid://shopify/Product/1,gid://shopify/ProductVariant/11,Shirt,ACTIVE,"sale, new, sale",10.00',
      'gid://shopify/Product/1,gid://shopify/ProductVariant/12,Shirt,ACTIVE,"new, sale",14.00',
    ].join("\n");
    const result = parseImportCsv(csv);
    expect(result.invalidRows).toHaveLength(0);
    expect(result.products[0].tags).toEqual(["sale", "new"]);
    expect(result.products[0].variants).toHaveLength(2);
  });
});
