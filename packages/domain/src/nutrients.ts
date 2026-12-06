import { combine } from "./metrics";

/**
 * The nutrients of the catch (see Nutrient in CONTEXT.md): the seven that coasts' taxa traits
 * carry per 100 g of raw flesh (coasts >= 4.30.0), and the daily intake each is set against,
 * in the same unit. The intakes are the Timor-Leste portal's (its pipeline's
 * `metadata.nutrients.RDI`), so the two sites agree.
 */
export const NUTRIENTS = {
  protein_g: 46,
  calcium_mg: 1000,
  iron_mg: 29.4,
  zinc_mg: 4.9,
  selenium_ug: 26,
  vitamin_a_ug: 500,
  omega3_g: 2.939,
} as const;

export type NutrientKey = keyof typeof NUTRIENTS;
export const NUTRIENT_KEYS = Object.keys(NUTRIENTS) as [NutrientKey, ...NutrientKey[]];

/** A taxon's content of each nutrient per 100 g, as its traits carry it. */
export type NutrientContent = Partial<Record<NutrientKey, number | null>>;

/** How many people's daily need of a nutrient `kg` of catch meets, given its content per 100 g. */
export const dailyNeeds = (nutrient: NutrientKey, kg: number, per100g: number) =>
  (kg * 10 * per100g) / NUTRIENTS[nutrient];

/**
 * A catch's content of each nutrient per 100 g: each taxon's content weighted by its kg, over
 * the taxa that have one; null where none has.
 */
export function mixContent(parts: { kg: number; content?: NutrientContent | null }[]) {
  const kg = parts.map((p) => p.kg);
  return Object.fromEntries(
    NUTRIENT_KEYS.map((n) => [
      n,
      combine(
        parts.map((p) => p.content?.[n]),
        "mean",
        kg,
      ),
    ]),
  ) as Record<NutrientKey, number | null>;
}
