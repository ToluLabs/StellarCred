import { describe, it, expect } from "vitest";
import { getPaginationSummary } from "./pagination";

describe("getPaginationSummary", () => {
  describe("zero items", () => {
    it("returns zeroed indices and disabled navigation when totalItems is 0", () => {
      expect(
        getPaginationSummary({ page: 1, pageSize: 10, totalItems: 0 }),
      ).toEqual({
        page: 1,
        pageSize: 10,
        totalItems: 0,
        totalPages: 0,
        startItem: 0,
        endItem: 0,
        hasPrev: false,
        hasNext: false,
      });
    });

    it("avoids negative indices for out-of-range pages when totalItems is 0", () => {
      expect(
        getPaginationSummary({ page: 0, pageSize: 10, totalItems: 0 }),
      ).toEqual({
        page: 1,
        pageSize: 10,
        totalItems: 0,
        totalPages: 0,
        startItem: 0,
        endItem: 0,
        hasPrev: false,
        hasNext: false,
      });

      expect(
        getPaginationSummary({ page: -5, pageSize: 10, totalItems: 0 }),
      ).toEqual({
        page: 1,
        pageSize: 10,
        totalItems: 0,
        totalPages: 0,
        startItem: 0,
        endItem: 0,
        hasPrev: false,
        hasNext: false,
      });

      expect(
        getPaginationSummary({ page: 99, pageSize: 10, totalItems: 0 }),
      ).toEqual({
        page: 1,
        pageSize: 10,
        totalItems: 0,
        totalPages: 0,
        startItem: 0,
        endItem: 0,
        hasPrev: false,
        hasNext: false,
      });
    });
  });

  describe("single page", () => {
    it("computes metadata for a single partial page", () => {
      expect(
        getPaginationSummary({ page: 1, pageSize: 10, totalItems: 7 }),
      ).toEqual({
        page: 1,
        pageSize: 10,
        totalItems: 7,
        totalPages: 1,
        startItem: 1,
        endItem: 7,
        hasPrev: false,
        hasNext: false,
      });
    });

    it("computes metadata for a single exact-fit page", () => {
      expect(
        getPaginationSummary({ page: 1, pageSize: 10, totalItems: 10 }),
      ).toEqual({
        page: 1,
        pageSize: 10,
        totalItems: 10,
        totalPages: 1,
        startItem: 1,
        endItem: 10,
        hasPrev: false,
        hasNext: false,
      });
    });

    it("computes metadata for a single item", () => {
      expect(
        getPaginationSummary({ page: 1, pageSize: 25, totalItems: 1 }),
      ).toEqual({
        page: 1,
        pageSize: 25,
        totalItems: 1,
        totalPages: 1,
        startItem: 1,
        endItem: 1,
        hasPrev: false,
        hasNext: false,
      });
    });
  });

  describe("multi-page datasets", () => {
    it("computes metadata for the first page", () => {
      expect(
        getPaginationSummary({ page: 1, pageSize: 10, totalItems: 35 }),
      ).toEqual({
        page: 1,
        pageSize: 10,
        totalItems: 35,
        totalPages: 4,
        startItem: 1,
        endItem: 10,
        hasPrev: false,
        hasNext: true,
      });
    });

    it("computes metadata for a middle page", () => {
      expect(
        getPaginationSummary({ page: 2, pageSize: 10, totalItems: 35 }),
      ).toEqual({
        page: 2,
        pageSize: 10,
        totalItems: 35,
        totalPages: 4,
        startItem: 11,
        endItem: 20,
        hasPrev: true,
        hasNext: true,
      });
    });

    it("computes metadata for a last partial page", () => {
      expect(
        getPaginationSummary({ page: 4, pageSize: 10, totalItems: 35 }),
      ).toEqual({
        page: 4,
        pageSize: 10,
        totalItems: 35,
        totalPages: 4,
        startItem: 31,
        endItem: 35,
        hasPrev: true,
        hasNext: false,
      });
    });

    it("computes metadata for a last full page", () => {
      expect(
        getPaginationSummary({ page: 3, pageSize: 10, totalItems: 30 }),
      ).toEqual({
        page: 3,
        pageSize: 10,
        totalItems: 30,
        totalPages: 3,
        startItem: 21,
        endItem: 30,
        hasPrev: true,
        hasNext: false,
      });
    });
  });

  describe("out-of-bounds page values", () => {
    it("clamps page 0 and negative pages to page 1", () => {
      const expected = {
        page: 1,
        pageSize: 10,
        totalItems: 35,
        totalPages: 4,
        startItem: 1,
        endItem: 10,
        hasPrev: false,
        hasNext: true,
      };

      expect(
        getPaginationSummary({ page: 0, pageSize: 10, totalItems: 35 }),
      ).toEqual(expected);
      expect(
        getPaginationSummary({ page: -4, pageSize: 10, totalItems: 35 }),
      ).toEqual(expected);
    });

    it("clamps pages greater than totalPages to the last page", () => {
      expect(
        getPaginationSummary({ page: 10, pageSize: 10, totalItems: 35 }),
      ).toEqual({
        page: 4,
        pageSize: 10,
        totalItems: 35,
        totalPages: 4,
        startItem: 31,
        endItem: 35,
        hasPrev: true,
        hasNext: false,
      });
    });
  });

  describe("defensive normalization and purity", () => {
    it("normalizes non-positive pageSize, negative totalItems, and non-finite inputs safely", () => {
      expect(
        getPaginationSummary({ page: 2, pageSize: 0, totalItems: 5 }),
      ).toEqual({
        page: 2,
        pageSize: 1,
        totalItems: 5,
        totalPages: 5,
        startItem: 2,
        endItem: 2,
        hasPrev: true,
        hasNext: true,
      });

      expect(
        getPaginationSummary({ page: 1, pageSize: 10, totalItems: -12 }),
      ).toEqual({
        page: 1,
        pageSize: 10,
        totalItems: 0,
        totalPages: 0,
        startItem: 0,
        endItem: 0,
        hasPrev: false,
        hasNext: false,
      });

      expect(
        getPaginationSummary({
          page: Number.NaN,
          pageSize: Number.NaN,
          totalItems: 3,
        }),
      ).toEqual({
        page: 1,
        pageSize: 1,
        totalItems: 3,
        totalPages: 3,
        startItem: 1,
        endItem: 1,
        hasPrev: false,
        hasNext: true,
      });
    });

    it("floors fractional page numbers and does not mutate the input object", () => {
      const input = { page: 2.8, pageSize: 10, totalItems: 35 };
      const result = getPaginationSummary(input);

      expect(result).toEqual({
        page: 2,
        pageSize: 10,
        totalItems: 35,
        totalPages: 4,
        startItem: 11,
        endItem: 20,
        hasPrev: true,
        hasNext: true,
      });
      expect(input).toEqual({ page: 2.8, pageSize: 10, totalItems: 35 });
    });
  });
});
