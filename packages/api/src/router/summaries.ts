import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  combine,
  comparable,
  FEW_LANDINGS,
  METRIC_KEYS,
  METRICS,
  MONTHLY_METRIC_KEYS,
  TAXA_METRIC_KEYS,
  TAXA_METRICS,
  twinOf,
  methodCoverage,
  methodKeys,
  methodsOf,
  METHODS,
  type Method,
  VULNERABILITY_BANDS,
  vulnerabilityBand,
  type Combine,
  type MetricKey,
  type TaxaMetricKey,
  type VulnerabilityBand,
} from "@repo/domain/metrics";
import {
  dailyNeeds,
  mixContent,
  NUTRIENT_KEYS,
  type NutrientContent,
  type NutrientKey,
} from "@repo/domain/nutrients";
import type { MeasuredCatch } from "@repo/domain/sizes";
import type { PipelineStage } from "mongoose";
import { DistrictSummaryModel } from "@repo/nosql/schema/district-summary";
import { GearSummaryDistrictModel } from "@repo/nosql/schema/gear-summary-district";
import { GearTaxaSummaryModel } from "@repo/nosql/schema/gear-taxa-summary";
import { HabitatSummaryModel } from "@repo/nosql/schema/habitat-summary";
import { HabitatTaxaSummaryModel } from "@repo/nosql/schema/habitat-taxa-summary";
import { LengthSummaryModel } from "@repo/nosql/schema/length-summary";
import { MonthlySummaryDistrictModel } from "@repo/nosql/schema/monthly-summary-district";
import { TaxaSummaryDistrictModel } from "@repo/nosql/schema/taxa-summary-district";
import { TaxaTraitsModel } from "@repo/nosql/schema/taxa-traits";
import { activeCountry } from "../lib/country";
import { createTRPCRouter, publicProcedure } from "../trpc";

/*
 * Portal summary queries. Every procedure takes the same scope (which
 * districts, which month window), combines values by the metric catalogue's
 * rules and returns typed rows in the dashboard's terms (`district`, `month`,
 * `taxon`). Coasts' column names stay in this file, so renaming one in
 * `export_portal` is fixed here and nowhere else. Averages across months,
 * districts or gears are weighted by the landings behind each value.
 */

/** A taxon's total and its share per group (district or gear), largest taxon first. */
export type CompositionRow = {
  taxon: string | null;
  total: number;
  groups: { group: string | null; value: number }[];
};

/** One month (`YYYY-MM`) with a value per district. */
export type MonthRow = { month: string; [series: string]: number | string | null };
/** One calendar month (1–12) with each district's mean across years. */
export type SeasonRow = { month: number; [district: string]: number | null };
export type DistrictRow = {
  district: string;
  sampling_rate: number | null;
  /** The same metrics over the same months a year earlier; null for all time. */
  previous: Record<MetricKey, number | null> | null;
} & Record<MetricKey, number | null>;
// Coasts leaves some catches without a taxon and some trips without a gear: those come back as null.
// Coasts writes the scientific name as the taxon.
export type TaxonRow = { district: string; taxon: string | null } & Partial<
  Record<TaxaMetricKey, number>
>;

const scope = z.object({
  /** Districts of the active country; all of them when left out, none when empty. */
  districts: z.array(z.string()).optional(),
  /** The last `months` complete months; all of them when left out. The current month is never in. */
  months: z.number().int().positive().optional(),
});
type Scope = z.infer<typeof scope>;

/** First day (UTC) of the month `by` months from `date`'s. Summaries are dated on the 1st, in UTC. */
const addMonths = (date: Date, by: number) =>
  new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + by, 1));

/**
 * First day (UTC) of the current month, where every window ends (excluded):
 * its landings are still coming in, so it would read as a drop.
 */
const thisMonth = () => addMonths(new Date(), 0);

/** First day (UTC) of the window's earliest month: `months` complete months back. */
const windowStart = (months: number) => addMonths(thisMonth(), -months);

const monthKey = (date: Date) => date.toISOString().slice(0, 7);
const monthDate = (key: string) => new Date(`${key}-01T00:00:00Z`);

/** Every month key from `start` to `end`, both included. */
function monthRange(start: string, end: string) {
  const keys: string[] = [];
  for (let d = monthDate(start); monthKey(d) <= end; d = addMonths(d, 1)) keys.push(monthKey(d));
  return keys;
}

/** The last complete month, where every window ends. */
const lastMonth = () => monthKey(addMonths(thisMonth(), -1));

/** The first month of the last `months` complete months; undefined for all time. */
const firstMonth = (months?: number) =>
  months ? monthKey(addMonths(monthDate(lastMonth()), -(months - 1))) : undefined;

/**
 * The months a scope selects, from `first`, the earliest with data, for all time, and the
 * district-months they make, which a total's coverage is out of.
 */
function selected(input: Scope, first: string) {
  const months = monthRange(firstMonth(input.months) ?? first, lastMonth());
  return { months, districtMonths: months.length * scopeDistricts(input.districts).length };
}

/** Districts in scope, checked against the active country. */
function scopeDistricts(districts?: string[]) {
  const known = activeCountry().districts;
  const unknown = districts?.filter((d) => !known.includes(d)) ?? [];
  if (unknown.length) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Unknown districts: ${unknown.join(", ")}`,
    });
  }
  return districts ?? known;
}

/** The Mongo filter for a scope. */
function match({ districts, months }: Scope) {
  return {
    gaul_2_name: { $in: scopeDistricts(districts) },
    date: { ...(months ? { $gte: windowStart(months) } : {}), $lt: thisMonth() },
  };
}

/** `map.get(key)`, creating the entry with `make()` first when it is missing. */
const entry = <K, V>(map: Map<K, V>, key: K, make: () => V) =>
  map.get(key) ?? map.set(key, make()).get(key)!;

/** The Mongo accumulator for a combine rule. */
const accumulate = (how: Combine) => (how === "sum" ? { $sum: "$value" } : { $avg: "$value" });

const sum = (values: readonly (number | null | undefined)[]) => combine(values, "sum") ?? 0;

/** Indicator values of one district in one month. */
type Cell = Record<string, number>;
/** month → district → indicator values. */
type Cells = Map<string, Map<string, Cell>>;

/** Add summary docs' values to month → district → values, each under `field(doc)`. */
function addCells<D extends { gaul_2_name: string; date: Date; value?: number | null }>(
  cells: Cells,
  docs: D[],
  field: (d: D) => string,
) {
  for (const d of docs) {
    if (d.value == null) continue;
    entry(
      entry(cells, monthKey(d.date), () => new Map()),
      d.gaul_2_name,
      (): Cell => ({}),
    )[field(d)] = d.value;
  }
  return cells;
}

/** Read district summaries into month → district → indicator values. */
async function districtCells(filter: object, indicators: string[]): Promise<Cells> {
  const docs = await DistrictSummaryModel.find({
    ...filter,
    indicator: { $in: indicators },
  }).lean();
  return addCells(new Map(), docs, (d) => d.indicator);
}

/**
 * Summary docs' values gathered per group and per cell, by default a district-month:
 * group → cell → field → value.
 */
function groupCells<D extends { gaul_2_name: string; date?: Date; value?: number | null }>(
  docs: D[],
  group: (d: D) => string | null,
  field: (d: D) => string,
  cell: (d: D) => string = (d) => `${d.gaul_2_name}|${d.date?.toISOString()}`,
) {
  const groups = new Map<string | null, Map<string, Cell>>();
  for (const d of docs) {
    if (d.value == null) continue;
    entry(
      entry(groups, group(d), () => new Map()),
      cell(d),
      (): Cell => ({}),
    )[field(d)] = d.value;
  }
  return groups;
}

/** The landings behind some cells and their CPUE and RPUE, weighted by them. */
function rates(byCell: Map<string, Cell>) {
  const cells = [...byCell.values()];
  const landings = cells.map((c) => c.n_submissions);
  return {
    landings: sum(landings),
    cpue: combine(
      cells.map((c) => c.cpue),
      "mean",
      landings,
    ),
    rpue: combine(
      cells.map((c) => c.rpue),
      "mean",
      landings,
    ),
  };
}

/** Recorded catch per taxon over a scope, split by `field`, largest taxon first. */
const catchByTaxon = (input: Scope, field: "gear" | "habitat"): PipelineStage[] => [
  { $match: { ...match(input), catch_kg: { $gt: 0 } } },
  { $group: { _id: { taxon: "$catch_taxon", group: `$${field}` }, value: { $sum: "$catch_kg" } } },
  {
    $group: {
      _id: "$_id.taxon",
      total: { $sum: "$value" },
      groups: { $push: { group: "$_id.group", value: "$value" } },
    },
  },
  { $project: { _id: 0, taxon: "$_id", total: 1, groups: 1 } },
  { $sort: { total: -1 } },
];

function daysIn(month: string) {
  const [year, m] = month.split("-").map(Number);
  return new Date(Date.UTC(year!, m!, 0)).getUTCDate();
}

/** Every taxon's traits, and a lookup of one taxon's. */
async function taxaTraits() {
  const traits = await TaxaTraitsModel.find({ catch_taxon: { $exists: true } }).lean();
  const byTaxon = new Map(traits.map((t) => [t.catch_taxon, t]));
  return {
    traits,
    traitsOf: (taxon: string | null) => (taxon ? byTaxon.get(taxon) : undefined),
  };
}

/** The recorded catch over a scope per month and taxon, each with its traits, and its kg per taxon and in all. */
async function catchTraits(input: Scope) {
  const [rows, traits] = await Promise.all([
    TaxaSummaryDistrictModel.aggregate<{
      _id: { month: string; taxon: string | null };
      kg: number;
    }>([
      { $match: { ...match(input), metric: "catch_kg", value: { $gt: 0 } } },
      {
        $group: {
          _id: {
            month: { $dateToString: { format: "%Y-%m", date: "$date" } },
            taxon: "$catch_taxon",
          },
          kg: { $sum: "$value" },
        },
      },
    ]).exec(),
    taxaTraits(),
  ]);
  const byTaxon = new Map<string | null, number>();
  const catches = rows.map(({ _id, kg }) => {
    const taxon = _id.taxon ?? null;
    byTaxon.set(taxon, (byTaxon.get(taxon) ?? 0) + kg);
    return { month: _id.month, taxon, kg, traits: traits.traitsOf(taxon) };
  });
  return { ...traits, catches, byTaxon, total: sum([...byTaxon.values()]) };
}

/** Taxon → a length trait, for the taxa that have it. */
const lengthsOf = <T extends { catch_taxon: string }>(traits: T[], key: keyof T) =>
  Object.fromEntries(
    traits.filter((t) => Number(t[key]) > 0).map((t) => [t.catch_taxon, Number(t[key])]),
  ) as Record<string, number>;

/** A metric's key, with its twin's for an estimate both methods make. */
const withTwin = (metric: MetricKey) => {
  const twin = twinOf(metric);
  return twin ? [metric, twin] : [metric];
};

/** Every cell of some months, as one list. */
const cellsOf = (cells: Cells, months: string[]) =>
  months.flatMap((m) => [...(cells.get(m)?.values() ?? [])]);

/**
 * The cells of some months a metric adds up (`keep`, null for all of them):
 * for an estimate both methods make, the shared district-months (CONTEXT.md)
 * when there are any, which `shared` says.
 */
function inTotals(cells: Cells, months: string[], metric: MetricKey) {
  const { cells: used, shared } = comparable(cellsOf(cells, months), metric);
  return { keep: shared ? new Set(used) : null, shared };
}

/** A year earlier's figure, when it was added up the same way as the window's: shared months both times or neither. */
const sameBasis = (value: number | null, sharedNow: boolean, sharedBefore: boolean) =>
  sharedNow === sharedBefore ? value : null;

/**
 * One metric over the districts in one month (those in `keep`, or all), the
 * landings behind it, and how many districts it combines: a total covers only
 * those with a value.
 */
function acrossDistricts(
  byDistrict: Map<string, Cell> | undefined,
  metric: MetricKey,
  keep: Set<Cell> | null,
) {
  const rows = [...(byDistrict?.values() ?? [])].filter((r) => !keep || keep.has(r));
  const landings = rows.map((r) => r.n_submissions);
  return {
    value: combine(
      rows.map((r) => r[metric]),
      METRICS[metric].overDistricts,
      landings,
    ),
    landings: sum(landings),
    districts: rows.filter((r) => r[metric] != null).length,
  };
}

/** Every metric of one district over the months in `cells`, each combined across months by its rule. */
function districtMetrics(
  cells: Cells,
  district: string,
  keep: (month: string) => boolean = () => true,
) {
  const months = [...cells]
    .filter(([month]) => keep(month))
    .map(([, byDistrict]) => byDistrict.get(district))
    .filter((c): c is Cell => !!c);
  const used = Object.fromEntries(METRIC_KEYS.map((m) => [m, comparable(months, m)]));
  return {
    metrics: Object.fromEntries(
      METRIC_KEYS.map((m) => [
        m,
        combine(
          used[m].cells.map((c) => c[m]),
          METRICS[m].overMonths,
          used[m].cells.map((c) => c.n_submissions),
        ),
      ]),
    ) as Record<MetricKey, number | null>,
    /** Whether each metric added up only the months both methods estimate. */
    shared: Object.fromEntries(METRIC_KEYS.map((m) => [m, used[m].shared])) as Record<
      MetricKey,
      boolean
    >,
    samplingRate: combine(
      months.map((c) => c.sampling_rate),
      "mean",
    ),
  };
}

/** One metric over some districts and months: districts combined per month, then the months. */
function overWindow(cells: Cells, months: string[], metric: MetricKey) {
  const { keep, shared } = inTotals(cells, months, metric);
  const perMonth = months.map((month) => ({
    month,
    ...acrossDistricts(cells.get(month), metric, keep),
  }));
  return {
    value: combine(
      perMonth.map((p) => p.value),
      METRICS[metric].overMonths,
      perMonth.map((p) => p.landings),
    ),
    perMonth,
    /** Whether it added up only the district-months both methods estimate. */
    shared,
    /** The district-months with a value behind it. */
    covered: sum(perMonth.map((p) => p.districts)),
  };
}

/** A taxa metric per taxon, largest first: each district's months combined, then the districts. */
function composition(input: Scope, metric: TaxaMetricKey) {
  const { overMonths, overDistricts } = TAXA_METRICS[metric];
  return TaxaSummaryDistrictModel.aggregate<CompositionRow>([
    { $match: { ...match(input), metric, value: { $gt: 0 } } },
    {
      $group: {
        _id: { taxon: "$catch_taxon", district: "$gaul_2_name" },
        value: accumulate(overMonths),
      },
    },
    {
      $group: {
        _id: "$_id.taxon",
        total: accumulate(overDistricts),
        groups: { $push: { group: "$_id.district", value: "$value" } },
      },
    },
    { $match: { total: { $gt: 0 } } },
    { $project: { _id: 0, taxon: "$_id", total: 1, groups: 1 } },
    { $sort: { total: -1 } },
  ]).exec();
}

const monthlyMetric = scope.extend({ metric: z.enum(MONTHLY_METRIC_KEYS) });

const warned = new Set<string>();
/** Log each unlisted district once per server process, where whoever maintains the registry will see it. */
function warnUnlisted(districts: string[]) {
  const fresh = districts.filter((d) => !warned.has(d));
  if (!fresh.length) return;
  fresh.forEach((d) => warned.add(d));
  console.warn(
    `Landings in districts missing from ${activeCountry().countryCode}'s registry (packages/domain/src/country.ts): ${fresh.join(", ")}`,
  );
}

export const summariesRouter = createTRPCRouter({
  /**
   * Every metric per district over the window, each combined across months by
   * its rule, the mean share of the fleet tracked behind the estimates, and the
   * same metrics over the same months a year earlier.
   */
  byDistrict: publicProcedure.input(scope).query(async ({ input }): Promise<DistrictRow[]> => {
    const { districts, months } = input;
    const start = months ? windowStart(months) : null;
    const cells = await districtCells(
      {
        ...match({ districts }),
        ...(start ? { date: { $gte: addMonths(start, -12), $lt: thisMonth() } } : {}),
      },
      [...METRIC_KEYS, "sampling_rate"],
    );
    const inWindow = (month: string) => !start || month >= monthKey(start);
    const yearEarlier = (month: string) => !!start && month < monthKey(addMonths(thisMonth(), -12));
    return scopeDistricts(districts).map((district) => {
      const now = districtMetrics(cells, district, inWindow);
      const before = start ? districtMetrics(cells, district, yearEarlier) : null;
      return {
        district,
        ...now.metrics,
        sampling_rate: now.samplingRate,
        previous:
          before &&
          (Object.fromEntries(
            METRIC_KEYS.map((m) => [
              m,
              sameBasis(before.metrics[m], now.shared[m], before.shared[m]),
            ]),
          ) as Record<MetricKey, number | null>),
      };
    });
  }),

  /**
   * The scope's figures over the window (all of it when `months` is left out),
   * against the same months a year earlier, and month by month.
   */
  headline: publicProcedure.input(scope).query(async ({ input }) => {
    const end = lastMonth();
    const start = firstMonth(input.months);
    const from = start ? monthKey(addMonths(monthDate(start), -12)) : undefined;

    const cells = await districtCells(
      {
        ...match({ districts: input.districts }),
        date: { ...(from ? { $gte: monthDate(from) } : {}), $lte: monthDate(end) },
      },
      [...METRIC_KEYS, "sampling_rate"],
    );
    const first = [...cells.keys()].sort()[0];
    if (!first) return null;

    const { months: window, districtMonths } = selected(input, first);
    // A year earlier with data and nothing since is still no data: a long gap in the surveys.
    if (!window.some((month) => cells.has(month))) return null;
    const previous = start ? monthRange(from!, monthKey(addMonths(monthDate(end), -12))) : null;

    return {
      window: { start: window[0], end },
      previous: previous && { start: previous[0], end: previous.at(-1)! },
      /** The district-months selected, which a figure's `covered` is out of. */
      districtMonths,
      /** Mean share of the fleet tracked behind the window's estimates. */
      samplingRate: combine(
        window.flatMap((m) => [...(cells.get(m)?.values() ?? [])].map((c) => c.sampling_rate)),
        "mean",
      ),
      metrics: Object.fromEntries(
        METRIC_KEYS.map((metric) => {
          const now = overWindow(cells, window, metric);
          const before = previous && overWindow(cells, previous, metric);
          return [
            metric,
            {
              value: now.value,
              previous: before && sameBasis(before.value, now.shared, before.shared),
              covered: now.covered,
              series: now.perMonth.map(({ month, value }) => ({ month, value })),
            },
          ];
        }),
      ) as Record<
        MetricKey,
        {
          value: number | null;
          previous: number | null;
          covered: number;
          series: { month: string; value: number | null }[];
        }
      >,
    };
  }),

  /**
   * One metric per month: a value per district, the district-months
   * (`YYYY-MM|district`) resting on fewer than FEW_LANDINGS landings, and the
   * districts combined (weighted by landings) with the same month a year
   * earlier, and how many districts each month combines. An estimate both
   * methods make gets the same per method (`methods`), both combining only the
   * shared district-months, the counts of district-months shared and left out,
   * and no year earlier: it shows none.
   */
  monthly: publicProcedure.input(monthlyMetric).query(async ({ input }) => {
    const { districts, months, metric } = input;
    const keys = methodKeys(metric);
    const start = months ? windowStart(months) : null;
    // A year more than the window, for the comparison.
    const from = start && !keys ? addMonths(start, -12) : start;
    const filter = {
      ...match({ districts }),
      ...(from ? { date: { $gte: from, $lt: thisMonth() } } : {}),
    };
    const [docs, landingDocs] = await Promise.all([
      MonthlySummaryDistrictModel.find({ ...filter, metric: { $in: withTwin(metric) } }).lean(),
      DistrictSummaryModel.find({ ...filter, indicator: "n_submissions" }).lean(),
    ]);
    const cells = addCells(
      addCells(new Map(), docs, (d) => d.metric),
      landingDocs,
      (d) => d.indicator,
    );
    const inWindow = (month: string) => !start || month >= monthKey(start);
    // Every month with a summary, valued or not: a month without a value draws a gap, not a zero.
    const all = [...new Set(docs.map((d) => monthKey(d.date)))].sort();
    const window = all.filter(inWindow);
    // Both methods add up the same district-months, so each set is built once.
    const now = inTotals(cells, window, metric).keep;
    const earlier = inTotals(
      cells,
      all.filter((m) => !inWindow(m)),
      metric,
    ).keep;
    const at = (key: MetricKey, month: string) =>
      acrossDistricts(cells.get(month), key, inWindow(month) ? now : earlier);
    const series = (key: MetricKey) => ({
      rows: window.map(
        (month): MonthRow => ({
          month,
          ...Object.fromEntries(
            [...(cells.get(month) ?? [])].flatMap(([district, c]) =>
              c[key] == null ? [] : [[district, c[key]]],
            ),
          ),
        }),
      ),
      overall: window.map((month) => {
        const { value, districts } = at(key, month);
        return {
          month,
          value,
          districts,
          previous: keys ? null : at(key, monthKey(addMonths(monthDate(month), -12))).value,
        };
      }),
    });
    const own = series(metric);
    return {
      ...own,
      thin: [...cells]
        .filter(([month]) => inWindow(month))
        .flatMap(([month, byDistrict]) =>
          [...byDistrict]
            .filter(([, c]) => c.n_submissions != null && c.n_submissions < FEW_LANDINGS)
            .map(([district]) => `${month}|${district}`),
        ),
      methods:
        keys &&
        (Object.fromEntries(
          METHODS.map((m) => [m, keys[m] === metric ? own : series(keys[m])]),
        ) as Record<Method, typeof own>),
      ...methodCoverage(cellsOf(cells, window), metric),
    };
  }),

  /**
   * One metric per calendar month over every year of data, each district's
   * value for that month averaged across years, and how many months of data
   * that rests on, per method (`methods`) for an estimate both methods make.
   * Months without a measurement are skipped, not counted as zero: a zero
   * claims the month was surveyed.
   */
  seasonality: publicProcedure
    .input(monthlyMetric.omit({ months: true }))
    .query(async ({ input }) => {
      const keys = methodKeys(input.metric);
      const docs = await MonthlySummaryDistrictModel.find({
        ...match(input),
        metric: { $in: withTwin(input.metric) },
      }).lean();
      // One pass: metric, calendar month and district → values; metric → months measured.
      const values = new Map<string, number[]>();
      const measured = new Map<string, Set<string>>();
      for (const d of docs) {
        if (d.value == null) continue;
        const key = `${d.metric}|${d.date.getUTCMonth() + 1}|${d.gaul_2_name}`;
        entry(values, key, () => []).push(d.value);
        entry(measured, d.metric, () => new Set<string>()).add(monthKey(d.date));
      }
      const districts = scopeDistricts(input.districts);
      const season = (metric: MetricKey): { months: number; rows: SeasonRow[] } => ({
        months: measured.get(metric)?.size ?? 0,
        rows: Array.from({ length: 12 }, (_, i) => {
          const row: SeasonRow = { month: i + 1 };
          for (const district of districts) {
            const vals = values.get(`${metric}|${i + 1}|${district}`);
            if (vals) row[district] = combine(vals, "mean");
          }
          return row;
        }),
      });
      const own = season(input.metric);
      return {
        ...own,
        methods:
          keys &&
          (Object.fromEntries(
            METHODS.map((m) => [m, keys[m] === input.metric ? own : season(keys[m])]),
          ) as Record<Method, typeof own>),
      };
    }),

  /** Landings, CPUE and RPUE per gear over the scope, most-used gear first. */
  byGear: publicProcedure.input(scope).query(async ({ input }) => {
    const docs = await GearSummaryDistrictModel.find({
      ...match(input),
      indicator: { $in: ["n_submissions", "cpue", "rpue"] },
      value: { $ne: null },
    }).lean();
    const gears = groupCells(
      docs,
      (d) => d.gear ?? null,
      (d) => d.indicator,
    );
    return [...gears]
      .map(([gear, byCell]) => ({ gear, ...rates(byCell) }))
      .filter((g) => g.landings > 0)
      .sort((a, b) => b.landings - a.landings);
  }),

  /**
   * Landings, CPUE and RPUE per habitat fished over the scope, most-fished first, and per
   * habitat and gear; unavailable before coasts 4.30.0 wrote the table.
   */
  byHabitat: publicProcedure.input(scope).query(async ({ input }) => {
    const [available, docs] = await Promise.all([
      HabitatSummaryModel.exists({ habitat: { $exists: true } }).then(Boolean),
      HabitatSummaryModel.find({
        ...match(input),
        indicator: { $in: ["n_submissions", "cpue", "rpue"] },
        value: { $ne: null },
      }).lean(),
    ]);
    // A cell is one gear in one district-month, so a habitat's gears are weighted by their landings.
    const pairs = new Map<string, Map<string | null, Map<string, Cell>>>();
    for (const d of docs) {
      if (d.value == null) continue;
      const gears = entry(pairs, d.habitat, () => new Map());
      entry(
        entry(gears, d.gear ?? null, () => new Map()),
        `${d.gaul_2_name}|${d.date.toISOString()}|${d.gear}`,
        (): Cell => ({}),
      )[d.indicator] = d.value;
    }
    const ranked = <T extends { landings: number }>(rows: T[]) =>
      rows.filter((r) => r.landings > 0).sort((a, b) => b.landings - a.landings);
    return {
      available,
      habitats: ranked(
        [...pairs].map(([habitat, gears]) => ({
          habitat,
          ...rates(new Map([...gears.values()].flatMap((byCell) => [...byCell]))),
        })),
      ),
      cells: ranked(
        [...pairs].flatMap(([habitat, gears]) =>
          [...gears].map(([gear, byCell]) => ({ habitat, gear, ...rates(byCell) })),
        ),
      ),
    };
  }),

  /**
   * Landings per district and month in scope, the latest month with any, when
   * coasts last pushed the summaries (the push's metadata document), and the
   * districts with landings that the country registry doesn't list, whose
   * figures no page shows until they are added to it.
   */
  coverage: publicProcedure.input(scope).query(async ({ input }) => {
    const filter = match(input);
    const [byMonth, meta, surveyed] = await Promise.all([
      // One value per district and month, as every other procedure reads them: coasts can write a
      // district twice when two GAUL units share its name.
      districtCells(filter, ["n_submissions"]),
      DistrictSummaryModel.collection.findOne<{ timestamp?: Date | Date[] }>({ type: "metadata" }),
      DistrictSummaryModel.distinct("gaul_2_name", {
        date: filter.date,
        indicator: "n_submissions",
        value: { $gt: 0 },
      }),
    ]);
    const known = activeCountry().districts;
    const unlisted = surveyed.filter((d): d is string => !!d && !known.includes(d)).sort();
    warnUnlisted(unlisted);
    const cells = [...byMonth]
      .flatMap(([month, districts]) =>
        [...districts].map(([district, c]) => ({ district, month, landings: c.n_submissions })),
      )
      .filter((c) => c.landings > 0);
    const months = cells.map((c) => c.month).sort();
    return {
      landings: sum(cells.map((c) => c.landings)),
      districts: new Set(cells.map((c) => c.district)).size,
      through: months.at(-1) ?? null,
      // mongolite writes R's length-1 vectors as one-element arrays.
      updatedAt: [meta?.timestamp].flat()[0] ?? null,
      cells,
      unlisted,
    };
  }),

  /** Taxa metrics per district and taxon, each combined across the window's months. */
  taxa: publicProcedure
    .input(scope.extend({ metrics: z.array(z.enum(TAXA_METRIC_KEYS)).nonempty() }))
    .query(async ({ input }): Promise<TaxonRow[]> => {
      const groups = await TaxaSummaryDistrictModel.aggregate<{
        _id: { district: string; taxon: string | null; metric: TaxaMetricKey };
        sum: number;
        avg: number;
      }>([
        { $match: { ...match(input), metric: { $in: input.metrics }, value: { $ne: null } } },
        {
          $group: {
            _id: { district: "$gaul_2_name", taxon: "$catch_taxon", metric: "$metric" },
            sum: { $sum: "$value" },
            avg: { $avg: "$value" },
          },
        },
      ]).exec();

      const rows = new Map<string, TaxonRow>();
      for (const { _id, sum, avg } of groups) {
        const { district, taxon, metric } = _id;
        const row = entry(rows, `${district}|${taxon}`, (): TaxonRow => ({ district, taxon }));
        row[metric] = TAXA_METRICS[metric].overMonths === "sum" ? sum : avg;
      }
      return [...rows.values()];
    }),

  /** One taxa metric per taxon, largest first: each district's months combined, then the districts. */
  composition: publicProcedure
    .input(scope.extend({ metric: z.enum(TAXA_METRIC_KEYS) }))
    .query(({ input }) => composition(input, input.metric)),

  /**
   * Catch per taxon landed by every boat, estimated by the FAO ARTFISH method,
   * largest first; the district-months it adds up (`covered`: those ARTFISH
   * estimates, not only those both methods do); and the share of the recorded
   * catch in them (`recordedCovered`), how far the recorded composition beside
   * it rests on the same landings. Unavailable before coasts 4.23.0.
   * ponytail: drop the gate once every country's portal has the species estimates.
   */
  speciesEstimates: publicProcedure.input(scope).query(async ({ input }) => {
    const metric = "estimated_catch_tn_fao";
    type Cell = { _id: { district: string; date: Date; metric: TaxaMetricKey }; value: number };
    // Both figures per district-month in one pass.
    const [rows, perCell] = await Promise.all([
      composition(input, metric),
      TaxaSummaryDistrictModel.aggregate<Cell>([
        { $match: { ...match(input), metric: { $in: [metric, "catch_kg"] }, value: { $gt: 0 } } },
        {
          $group: {
            _id: { district: "$gaul_2_name", date: "$date", metric: "$metric" },
            value: { $sum: "$value" },
          },
        },
      ]).exec(),
    ]);
    const key = ({ _id }: Cell) => `${_id.district}|${_id.date.toISOString()}`;
    const cells = perCell.filter((c) => c._id.metric === metric);
    const recorded = perCell.filter((c) => c._id.metric === "catch_kg");
    const estimated = new Set(cells.map(key));
    const recordedKg = sum(recorded.map((c) => c.value));
    return {
      // Any estimate in the selection settles it; only without one is the whole collection asked.
      available: rows.length > 0 || !!(await TaxaSummaryDistrictModel.exists({ metric })),
      rows,
      covered: cells.length,
      recordedCovered: recordedKg
        ? sum(recorded.filter((c) => estimated.has(key(c))).map((c) => c.value)) / recordedKg
        : 0,
    };
  }),

  /** Recorded catch per taxon and gear over the scope; unavailable before coasts 4.15.0 wrote the table. */
  gearComposition: publicProcedure.input(scope).query(async ({ input }) => {
    const [available, rows] = await Promise.all([
      GearTaxaSummaryModel.exists({ catch_taxon: { $exists: true } }).then(Boolean),
      GearTaxaSummaryModel.aggregate<CompositionRow>(catchByTaxon(input, "gear")).exec(),
    ]);
    return { available, rows };
  }),

  /**
   * Recorded catch per taxon and habitat fished over the scope, and the nutrients of each
   * habitat's catch with its share of the catch; unavailable before coasts 4.30.0.
   */
  habitatComposition: publicProcedure.input(scope).query(async ({ input }) => {
    const [available, rows, { traits, traitsOf }] = await Promise.all([
      HabitatTaxaSummaryModel.exists({ catch_taxon: { $exists: true } }).then(Boolean),
      HabitatTaxaSummaryModel.aggregate<CompositionRow>(catchByTaxon(input, "habitat")).exec(),
      taxaTraits(),
    ]);
    const byHabitat = new Map<string | null, { kg: number; content?: NutrientContent }[]>();
    for (const { taxon, groups } of rows)
      for (const { group, value } of groups)
        entry(byHabitat, group, () => []).push({ kg: value, content: traitsOf(taxon) });
    const total = sum(rows.map((r) => r.total));
    return {
      available,
      rows,
      nutrients: {
        available: traits.some((t) => t.protein_g != null),
        habitats: [...byHabitat]
          .map(([habitat, parts]) => {
            const kg = sum(parts.map((p) => p.kg));
            return {
              habitat: habitat!,
              catch_kg: kg,
              share: total > 0 ? (100 * kg) / total : null,
              content: mixContent(parts),
            };
          })
          .sort((a, b) => b.catch_kg - a.catch_kg),
      },
    };
  }),

  /**
   * The nutrients of the recorded catch over the scope (taxa traits of coasts >= 4.30.0): its
   * content per 100 g over the window and per taxon, and per month, by each method the country
   * has, the people a day whose needs the estimate of the whole catch meets, at the mix recorded
   * that month, or the window's where that month recorded no catch.
   */
  nutrients: publicProcedure.input(scope).query(async ({ input }) => {
    const estimate = methodKeys("estimated_catch_tn")!;
    const methods = methodsOf(activeCountry());
    const [{ traits, traitsOf, catches, byTaxon, total }, cells] = await Promise.all([
      catchTraits(input),
      districtCells(
        match(input),
        methods.map((m) => estimate[m]),
      ),
    ]);

    const byMonth = new Map<string, { kg: number; content?: NutrientContent }[]>();
    for (const { month, kg, traits: content } of catches)
      entry(byMonth, month, () => []).push({ kg, content });

    const scored = sum(
      [...byTaxon].filter(([t]) => traitsOf(t)?.protein_g != null).map(([, kg]) => kg),
    );
    const windowMix = mixContent(
      [...byTaxon].map(([taxon, kg]) => ({ kg, content: traitsOf(taxon) })),
    );
    // A month the model estimates but nobody surveyed (Timor-Leste) borrows the window's mix.
    const mixes = [...new Set([...byMonth.keys(), ...cells.keys()])].sort().map((month) => {
      const parts = byMonth.get(month);
      return { month, mix: parts ? mixContent(parts) : windowMix, borrowed: !parts };
    });
    const supply = methods.map((method) => {
      const months = mixes.map(({ month, mix, borrowed }) => {
        const estimates = [...(cells.get(month)?.values() ?? [])]
          .map((c) => c[estimate[method]])
          .filter((v): v is number => v != null);
        const estimatedKg = estimates.length ? 1000 * sum(estimates) : null;
        return {
          month,
          estimated_kg: estimatedKg,
          /** Districts whose estimate the month adds up. */
          districts: estimates.length,
          borrowed,
          people: Object.fromEntries(
            NUTRIENT_KEYS.map((n) => [
              n,
              estimatedKg != null && mix[n] != null
                ? dailyNeeds(n, estimatedKg, mix[n]!) / daysIn(month)
                : null,
            ]),
          ) as Record<NutrientKey, number | null>,
        };
      });
      // A day's average over the months with an estimate, each month counted by its days.
      const days = months.map((m) => daysIn(m.month));
      const people = Object.fromEntries(
        NUTRIENT_KEYS.map((n) => [
          n,
          combine(
            months.map((m) => m.people[n]),
            "mean",
            days,
          ),
        ]),
      ) as Record<NutrientKey, number | null>;
      return { method, months, people };
    });
    const first = [...cells.keys()].sort()[0];

    return {
      available: traits.some((t) => t.protein_g != null),
      /** Share (%) of the recorded catch whose taxon has nutrient values. */
      coverage: total > 0 ? (100 * scored) / total : null,
      content: windowMix,
      supply,
      /** The district-months selected, which the months' `districts` cover part of (Coverage in CONTEXT.md). */
      districtMonths: first ? selected(input, first).districtMonths : 0,
      species: [...byTaxon]
        .map(([taxon, kg]) => ({
          taxon,
          catch_kg: kg,
          share: total > 0 ? (100 * kg) / total : null,
          content: mixContent([{ kg, content: traitsOf(taxon) }]),
        }))
        .sort((a, b) => b.catch_kg - a.catch_kg),
    };
  }),

  /**
   * Price per kg of each taxon, weighted by its catch in each district and
   * month; most-landed first. Unavailable before coasts 4.15.0, whose taxa
   * traits mark the corrected prices (older ones divided a trip's value by one taxon's weight).
   * ponytail: drop the gate once every country's portal has taxa traits.
   */
  speciesPrice: publicProcedure.input(scope).query(async ({ input }) => {
    const [available, docs] = await Promise.all([
      TaxaTraitsModel.exists({ catch_taxon: { $exists: true } }).then(Boolean),
      TaxaSummaryDistrictModel.find({
        ...match(input),
        metric: { $in: ["catch_kg", "price_kg"] },
        value: { $ne: null },
      }).lean(),
    ]);
    if (!available) return { available, rows: [] };
    const taxa = groupCells(
      docs.filter((d) => d.catch_taxon),
      (d) => d.catch_taxon,
      (d) => d.metric,
    );
    const rows = [...taxa]
      .map(([taxon, byCell]) => {
        const cells = [...byCell.values()];
        return {
          taxon: taxon!,
          catch_kg: sum(cells.map((c) => c.catch_kg)),
          price_kg: combine(
            cells.map((c) => c.price_kg),
            "mean",
            cells.map((c) => c.catch_kg),
          ),
        };
      })
      .filter((t): t is typeof t & { price_kg: number } => t.price_kg != null && t.catch_kg > 0)
      .sort((a, b) => b.catch_kg - a.catch_kg);
    return { available: true, rows };
  }),

  /** Each taxon's common name from FishBase, for the taxa that have one. */
  speciesNames: publicProcedure.query(async () => {
    const traits = await TaxaTraitsModel.find(
      { english_name: { $nin: [null, ""] } },
      { catch_taxon: 1, english_name: 1 },
    ).lean();
    return Object.fromEntries(traits.map((t) => [t.catch_taxon, t.english_name as string]));
  }),

  /**
   * Recorded catch by the FishBase traits of each taxon: per month, the share
   * in each vulnerability band, the share of sharks and rays and the mean
   * trophic level; and per taxon, its catch and traits. Taxa with no traits
   * count as unknown.
   */
  speciesTraits: publicProcedure.input(scope).query(async ({ input }) => {
    const { traits, traitsOf, catches, byTaxon, total } = await catchTraits(input);

    type Month = {
      total: number;
      bands: Record<VulnerabilityBand | "unknown", number>;
      sharks: number;
      tl: number;
      tlKg: number;
    };
    let scored = 0;
    const months = new Map<string, Month>();
    for (const { month, kg, traits: t } of catches) {
      const m = entry(
        months,
        month,
        (): Month => ({
          total: 0,
          bands: { low: 0, moderate: 0, high: 0, very_high: 0, unknown: 0 },
          sharks: 0,
          tl: 0,
          tlKg: 0,
        }),
      );
      m.total += kg;
      const band = vulnerabilityBand(t?.vulnerability);
      m.bands[band ?? "unknown"] += kg;
      if (band) scored += kg;
      if (t?.class === "Elasmobranchii") m.sharks += kg;
      if (t?.trophic_level != null) {
        m.tl += t.trophic_level * kg;
        m.tlKg += kg;
      }
    }

    const share = (kg: number, of: number) => (of > 0 ? (100 * kg) / of : null);
    const bands = [...VULNERABILITY_BANDS, "unknown"] as const;
    const all = [...months.values()];
    return {
      traitsAvailable: traits.some((t) => t.vulnerability != null),
      /** Share (%) of the recorded catch whose taxon has a vulnerability score. */
      coverage: share(scored, total),
      /** Shares (%) of the whole window's recorded catch: highly or very highly vulnerable, sharks and rays. */
      window: {
        high: share(sum(all.map((m) => m.bands.high + m.bands.very_high)), total),
        sharks_rays: share(sum(all.map((m) => m.sharks)), total),
      },
      months: [...months]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([month, m]) => ({
          month,
          catch_kg: m.total,
          ...(Object.fromEntries(bands.map((b) => [b, share(m.bands[b], m.total)])) as Record<
            (typeof bands)[number],
            number | null
          >),
          sharks_rays: share(m.sharks, m.total),
          trophic_level: m.tlKg > 0 ? m.tl / m.tlKg : null,
        })),
      species: [...byTaxon]
        .map(([taxon, kg]) => {
          const t = traitsOf(taxon);
          return {
            taxon,
            english_name: t?.english_name ?? null,
            catch_kg: kg,
            share: share(kg, total),
            vulnerability: t?.vulnerability ?? null,
            vulnerability_min: t?.vulnerability_min ?? null,
            vulnerability_max: t?.vulnerability_max ?? null,
            n_species: t?.n_species ?? null,
            n_threatened: t?.n_threatened ?? null,
            n_cites: t?.n_cites ?? null,
            iucn_code: t?.iucn_code ?? null,
            trophic_level: t?.trophic_level ?? null,
            sharks_rays: t?.class === "Elasmobranchii",
          };
        })
        .sort((a, b) => b.catch_kg - a.catch_kg),
    };
  }),

  /**
   * Recorded catch per length class of each taxon and gear over the scope, with
   * the trips measured behind it, and each taxon's lengths at maturity and optimum.
   */
  lengths: publicProcedure.input(scope).query(async ({ input }) => {
    type Id = { taxon: string; gear: string | null };
    const [available, [facets], maturity] = await Promise.all([
      LengthSummaryModel.exists({ catch_taxon: { $exists: true } }).then(Boolean),
      LengthSummaryModel.aggregate<{
        classes: { _id: Id & { min: number; max: number | null }; catch_kg: number }[];
        trips: { _id: Id; trips: number }[];
      }>([
        { $match: match(input) },
        {
          $facet: {
            classes: [
              {
                $group: {
                  _id: {
                    taxon: "$catch_taxon",
                    gear: "$gear",
                    min: "$length_min",
                    max: "$length_max",
                  },
                  catch_kg: { $sum: "$catch_kg" },
                },
              },
            ],
            // n_trips repeats on every length class of a taxon, gear, district and month: count it once each.
            trips: [
              {
                $group: {
                  _id: {
                    taxon: "$catch_taxon",
                    gear: "$gear",
                    district: "$gaul_2_name",
                    date: "$date",
                  },
                  n: { $first: "$n_trips" },
                },
              },
              {
                $group: { _id: { taxon: "$_id.taxon", gear: "$_id.gear" }, trips: { $sum: "$n" } },
              },
            ],
          },
        },
      ]).exec(),
      TaxaTraitsModel.find(
        { $or: [{ length_maturity_cm: { $gt: 0 } }, { length_optimum_cm: { $gt: 0 } }] },
        { catch_taxon: 1, length_maturity_cm: 1, length_optimum_cm: 1 },
      ).lean(),
    ]);
    const measured = new Map<string, MeasuredCatch>();
    const of = ({ taxon, gear }: Id) =>
      entry(
        measured,
        `${taxon}|${gear}`,
        (): MeasuredCatch => ({ taxon, gear: gear ?? null, classes: [], trips: 0 }),
      );
    for (const { _id, catch_kg } of facets?.classes ?? []) {
      of(_id).classes.push({ length_min: _id.min, length_max: _id.max ?? null, catch_kg });
    }
    for (const { _id, trips } of facets?.trips ?? []) of(_id).trips = trips;
    return {
      /** Whether this database has length summaries at all (coasts 4.15.0 onwards). */
      available,
      measured: [...measured.values()],
      maturity: lengthsOf(maturity, "length_maturity_cm"),
      optimum: lengthsOf(maturity, "length_optimum_cm"),
    };
  }),
});
