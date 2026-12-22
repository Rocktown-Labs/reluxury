import { describe, expect, it } from "vitest";

import { selectHomepageWorkshops } from "@/lib/workshops";

const now = new Date("2026-12-21T12:00:00.000Z");

describe("selectHomepageWorkshops", () => {
  it("returns only published future workshops in date order", () => {
    const result = selectHomepageWorkshops(
      [
        { id: "later", isActive: true, startDate: "2027-03-10T18:00:00.000Z" },
        { id: "past", isActive: true, startDate: "2026-12-01T18:00:00.000Z" },
        { id: "soon", isActive: true, startDate: "2027-01-05T18:00:00.000Z" },
        { id: "draft", isActive: false, startDate: "2027-01-01T18:00:00.000Z" },
        { id: "next", isActive: true, startDate: "2027-02-01T18:00:00.000Z" },
        {
          id: "today",
          isActive: true,
          startDate: "2026-12-21T18:00:00.000Z",
        },
      ],
      { limit: 3, now }
    );

    expect(result.map((event) => event.id)).toEqual(["today", "soon", "next"]);
  });

  it("preserves real sold-out availability and returns nothing when empty", () => {
    expect(selectHomepageWorkshops([], { now })).toEqual([]);
    expect(
      selectHomepageWorkshops(
        [
          {
            id: "sold-out",
            isActive: true,
            remaining: 0,
            startDate: "2027-01-05T18:00:00.000Z",
          },
          {
            id: "available",
            isActive: true,
            remaining: 4,
            startDate: "2027-01-08T18:00:00.000Z",
          },
        ],
        { now }
      )
    ).toMatchObject([
      { id: "sold-out", remaining: 0 },
      { id: "available", remaining: 4 },
    ]);
  });
});
