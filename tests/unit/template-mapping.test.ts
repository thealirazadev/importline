import { describe, expect, it } from "vitest";
import { templateMappingFor, validateMapping } from "@/lib/import/mapping";

const headers = ["SKU", "Title", "Price EUR", "Qty"];

describe("templateMappingFor", () => {
  it("turns a stored field map into this file's header map", () => {
    const stored = JSON.stringify({ sku: "SKU", name: "Title", price: "Price EUR" });
    expect(templateMappingFor(headers, stored)).toEqual({
      SKU: "sku",
      Title: "name",
      "Price EUR": "price",
    });
  });

  it.each([
    ["not JSON", "{sku: SKU"],
    ["an empty string", ""],
    ["JSON null", "null"],
    ["an array", '["SKU"]'],
    ["a string", '"SKU"'],
    ["a number", "42"],
  ])("returns null for %s", (_label, stored) => {
    expect(templateMappingFor(headers, stored)).toBeNull();
  });

  it("drops unknown fields, non-string headers and headers the file lacks", () => {
    const stored = JSON.stringify({
      sku: "SKU",
      colour: "Qty",
      name: 7,
      price: "Price USD",
      stock: "Qty",
    });
    expect(templateMappingFor(headers, stored)).toEqual({ SKU: "sku", Qty: "stock" });
  });

  it("returns null when no entry applies to this file", () => {
    expect(templateMappingFor(headers, JSON.stringify({ sku: "Code" }))).toBeNull();
    expect(templateMappingFor(headers, "{}")).toBeNull();
  });

  it("matches headers by NFC/trim and answers in this file's spelling", () => {
    const fileHeaders = [" SKU", "Café name ", "Price EUR"];
    const stored = JSON.stringify({ sku: "SKU ", name: "Café name", price: "Price EUR" });
    const mapping = templateMappingFor(fileHeaders, stored);
    expect(mapping).toEqual({ " SKU": "sku", "Café name ": "name", "Price EUR": "price" });
    expect(validateMapping(fileHeaders, mapping).errors).toBeNull();
  });

  it("maps each file header at most once", () => {
    const stored = JSON.stringify({ name: "Title", description: "Title" });
    expect(templateMappingFor(headers, stored)).toEqual({ Title: "name" });
  });
});

describe("duplicate headers", () => {
  const duplicated = ["SKU", "Name", "Price", "Price"];

  it("refuses to map a header that names more than one column", () => {
    const result = validateMapping(duplicated, { SKU: "sku", Name: "name", Price: "price" });
    expect(result.fieldMap).toBeNull();
    expect(result.errors?.Price).toMatch(/more than one column/);
  });

  it("still allows ignoring a duplicated header", () => {
    const result = validateMapping(["SKU", "Name", "Cost", "", ""], {
      SKU: "sku",
      Name: "name",
      Cost: "price",
      "": null,
    });
    expect(result.errors).toBeNull();
  });

  it("does not pre-fill a duplicated header from a template", () => {
    const stored = JSON.stringify({ sku: "SKU", name: "Name", price: "Price" });
    expect(templateMappingFor(duplicated, stored)).toEqual({ SKU: "sku", Name: "name" });
  });
});
