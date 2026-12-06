import { expect, test } from "vitest";
import { dailyNeeds, mixContent } from "./nutrients";

test("a kg of catch meets the daily needs its content per 100 g covers ten times over", () => {
  // 20 g of protein per 100 g is 200 g a kg, the daily 46 g of 4.35 people.
  expect(dailyNeeds("protein_g", 1, 20)).toBeCloseTo(200 / 46);
  expect(dailyNeeds("calcium_mg", 2, 50)).toBeCloseTo(1);
});

test("a catch's content weighs each taxon by its kg and skips the taxa without one", () => {
  const mix = mixContent([
    { kg: 30, content: { protein_g: 20, calcium_mg: 100 } },
    { kg: 10, content: { protein_g: 16, calcium_mg: null } },
    { kg: 60, content: null },
  ]);
  expect(mix.protein_g).toBeCloseTo((30 * 20 + 10 * 16) / 40);
  expect(mix.calcium_mg).toBe(100);
  expect(mix.zinc_mg).toBeNull();
});
