// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { beforeEach, expect, test, vi } from "vitest";
const parser = vi.hoisted(() => ({ getDocument: vi.fn() }));
vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => ({ getDocument: parser.getDocument, GlobalWorkerOptions: {} }));
import { pdfRedactionContext } from "../../../src/core/config.js";
import { extractPDF, pdfMaxTextBytes } from "./referencePDF.js";

const read = vi.fn();
const cancel = vi.fn();
const releaseLock = vi.fn();
const cleanup = vi.fn();
const destroy = vi.fn();
const getPage = vi.fn();
beforeEach(() => {
  vi.resetAllMocks();
  const page = {
    streamTextContent: () => ({ getReader: () => ({ read, cancel, releaseLock }) }),
    getTextContent: () => { throw new Error("Whole-page aggregation must not be used"); },
    cleanup,
  };
  getPage.mockResolvedValue(page);
  parser.getDocument.mockReturnValue({ promise: Promise.resolve({ numPages: 2, getPage }), destroy });
});

test("stops consuming chunks and pages when the UTF-8 output budget is exceeded, withholding the first page whole", async () => {
  read.mockResolvedValueOnce({ done: false, value: { items: [{ str: "visible", hasEOL: true }] } })
    .mockResolvedValueOnce({ done: false, value: { items: [{ str: "é".repeat(pdfMaxTextBytes / 2), hasEOL: false }] } })
    .mockRejectedValue(new Error("Must not request remaining page text"));
  expect(await extractPDF(new Uint8Array([1]), { startPage: 1, pageCount: 2 })).toEqual({
    totalPages: 2, pages: [{ number: 1, text: "" }], nextPage: 2, withheldPage: 1, stopped: false, before: "", after: "",
  });
  expect(read).toHaveBeenCalledTimes(2);
  expect(getPage).toHaveBeenCalledTimes(1);
  expect(cancel).toHaveBeenCalledOnce();
  expect(releaseLock).toHaveBeenCalledOnce();
  expect(cleanup).toHaveBeenCalledOnce();
  expect(destroy).toHaveBeenCalledOnce();
});

test("a failed stream is sanitized and releases its reader and document", async () => {
  read.mockRejectedValue(new Error("private document contents"));
  await expect(extractPDF(new Uint8Array([1]), { startPage: 1, pageCount: 1 })).rejects.toThrow("This PDF could not be read, or the requested page is unavailable.");
  expect(releaseLock).toHaveBeenCalledOnce();
  expect(cleanup).toHaveBeenCalledOnce();
  expect(destroy).toHaveBeenCalledOnce();
});

test("past the budget, a later page is not returned and its start is the redactor's context", async () => {
  read.mockResolvedValueOnce({ done: false, value: { items: [{ str: "one", hasEOL: true }] } })
    .mockResolvedValueOnce({ done: true })
    .mockResolvedValueOnce({ done: false, value: { items: [{ str: "OVER", hasEOL: false }] } })
    .mockResolvedValueOnce({ done: false, value: { items: [{ str: "x".repeat(pdfMaxTextBytes), hasEOL: false }] } })
    .mockRejectedValue(new Error("Must not request remaining page text"));
  const result = await extractPDF(new Uint8Array([1]), { startPage: 1, pageCount: 2 });
  expect(result).toEqual({
    totalPages: 2, pages: [{ number: 1, text: "one" }], nextPage: 2, withheldPage: null, stopped: true,
    before: "", after: `\n\nOVER${"x".repeat(pdfRedactionContext - 6)}`,
  });
  expect(getPage).toHaveBeenCalledTimes(2);
});

test("an overflow on a short item keeps reading the stopped page's start, up to the redactor's context", async () => {
  read.mockResolvedValueOnce({ done: false, value: { items: [{ str: "a".repeat(pdfMaxTextBytes - 10), hasEOL: false }] } })
    .mockResolvedValueOnce({ done: true })
    .mockResolvedValueOnce({ done: false, value: { items: [{ str: "SHORT-OVER-12", hasEOL: false }] } })
    .mockResolvedValueOnce({ done: false, value: { items: [{ str: "NEXT", hasEOL: false }] } })
    .mockResolvedValueOnce({ done: false, value: { items: [{ str: "z".repeat(pdfRedactionContext), hasEOL: false }] } })
    .mockRejectedValue(new Error("Must not request text past the redactor's context"));
  const result = await extractPDF(new Uint8Array([1]), { startPage: 1, pageCount: 2 });
  expect(result).toMatchObject({ nextPage: 2, withheldPage: null, stopped: true, before: "" });
  expect(result.pages).toEqual([{ number: 1, text: "a".repeat(pdfMaxTextBytes - 10) }]);
  expect(result.after).toBe(`\n\nSHORT-OVER-12NEXT${"z".repeat(pdfRedactionContext)}`.slice(0, pdfRedactionContext));
  expect(read).toHaveBeenCalledTimes(5);
});

test("a withheld first page is the call's start page, not page 1", async () => {
  read.mockResolvedValueOnce({ done: false, value: { items: [{ str: "page one", hasEOL: false }] } })
    .mockResolvedValueOnce({ done: true })
    .mockResolvedValueOnce({ done: false, value: { items: [{ str: "x".repeat(pdfMaxTextBytes + 1), hasEOL: false }] } })
    .mockRejectedValue(new Error("Must not request remaining page text"));
  expect(await extractPDF(new Uint8Array([1]), { startPage: 2, pageCount: 1 })).toEqual({
    totalPages: 2, pages: [{ number: 2, text: "" }], nextPage: null, withheldPage: 2, stopped: false, before: "page one\n\n", after: "",
  });
});
