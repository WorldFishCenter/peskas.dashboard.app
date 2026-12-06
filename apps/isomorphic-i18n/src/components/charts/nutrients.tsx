import { useMemo, useState } from "react";
import { CartesianGrid, Line, LineChart, XAxis, YAxis, type XAxisTickContentProps } from "recharts";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { ChartContainer, ChartTooltip, ChartTooltipContent } from "@workspace/ui/components/chart";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select";
import type { Method } from "@repo/domain/metrics";
import { dailyNeeds, NUTRIENT_KEYS, type NutrientKey } from "@repo/domain/nutrients";
import { useT } from "@/i18n/use-lang";
import { ChartCard } from "@/components/charts/chart-card";
import { CHART_HEIGHT, ChartGate } from "@/components/charts/chart-state";
import { HeatCell, valueRange } from "@/components/charts/heat-cell";
import { BarCell } from "@/components/charts/inline-bars";
import { CoverageTick } from "@/components/charts/metric-trend";
import { CoverageBadge } from "@/components/dashboard/headline";
import { DataTable } from "@/components/data-table/data-table";
import { MethodToggle } from "@/components/filters/method-toggle";
import { trackEvent } from "@/lib/analytics";
import {
  formatApprox,
  formatNumber,
  formatPercent,
  formatTick,
  habitatLabel,
  monthAxis,
  monthTooltipLabel,
} from "@/lib/dashboard/format";
import { districtCounts, METHOD_COLOR } from "@/lib/dashboard/metrics";
import { useSpeciesName } from "@/lib/dashboard/species";
import { useDistrictScope } from "@/store/filters";
import { api } from "@/trpc/react";

type Translate = ReturnType<typeof useT>["t"];
type People = Record<NutrientKey, number | null>;

const nutrientName = (t: Translate, n: NutrientKey) => t(`nutrient-${n}`);
const midSentence = (name: string) => name.charAt(0).toLowerCase() + name.slice(1);

const perKg = (content: People) =>
  Object.fromEntries(
    NUTRIENT_KEYS.map((n) => [n, content[n] == null ? null : dailyNeeds(n, 1, content[n])]),
  ) as People;

function useNutrients() {
  const scope = useDistrictScope();
  return api.summaries.nutrients.useQuery(scope.input, scope.options);
}

// No catch in scope, or a coasts too old to publish nutrients.
const emptyText = (t: Translate, available: boolean | undefined) =>
  t(available === false ? "text-nutrients-not-published" : "text-no-data-available-for-filters");

const features = tableFeatures({});
type PerKgRow = { nutrient: NutrientKey; per100g: number | null; people: number | null };
const perKgColumn = createColumnHelper<typeof features, PerKgRow>();

/** What a kg of the recorded catch holds of each nutrient, and how many people's daily need it meets. */
export function NutrientsPerKg() {
  const { t, lang } = useT();
  const query = useNutrients();
  const rows = useMemo(() => {
    const content = query.data?.content;
    if (!content) return [];
    const people = perKg(content);
    return NUTRIENT_KEYS.map((n) => ({ nutrient: n, per100g: content[n], people: people[n] }));
  }, [query.data]);
  const columns = useMemo(() => {
    const max = Math.max(0, ...rows.map((r) => r.people ?? 0));
    return perKgColumn.columns([
      perKgColumn.accessor("nutrient", {
        header: t("text-nutrient"),
        cell: ({ getValue }) => <span className="font-medium">{nutrientName(t, getValue())}</span>,
      }),
      perKgColumn.accessor("per100g", {
        header: () => <span className="block text-right">{t("text-per-100g")}</span>,
        cell: ({ row, getValue }) => (
          <span className="block text-right tabular-nums">
            {getValue() == null
              ? "–"
              : `${formatNumber(getValue(), lang)} ${t(`nutrient-${row.original.nutrient}-unit`)}`}
          </span>
        ),
      }),
      perKgColumn.accessor("people", {
        header: () => <span className="whitespace-normal">{t("text-people-per-kg")}</span>,
        cell: ({ getValue }) => (
          <BarCell value={getValue()} max={max} label={formatNumber(getValue(), lang)} />
        ),
      }),
    ]);
  }, [rows, t, lang]);
  const table = useTable({ features, data: rows, columns });
  const protein = rows.find((r) => r.nutrient === "protein_g")?.people;

  return (
    <ChartCard
      id="nutrients-per-kg"
      title={t("title-nutrients-per-kg")}
      description={[
        t("text-nutrients-per-kg-description"),
        protein != null &&
          t("text-nutrients-per-kg-example", { people: formatNumber(protein, lang) }),
      ]
        .filter(Boolean)
        .join(" ")}
      info="info-nutrients-per-kg"
      download={rows.map((r) => ({
        nutrient: r.nutrient,
        per_100g: r.per100g,
        people_per_kg: r.people,
      }))}
      footer={
        query.data?.available &&
        query.data.coverage != null &&
        t("text-nutrients-coverage", { pct: formatPercent(query.data.coverage, lang) })
      }
    >
      <ChartGate
        query={query}
        isEmpty={!rows.some((r) => r.people != null)}
        emptyDescription={emptyText(t, query.data?.available)}
      >
        <DataTable table={table} />
      </ChartGate>
    </ChartCard>
  );
}

/**
 * Per month, how many people a day the estimate of the whole catch would supply, by one method
 * at a time. It adds up only the districts with an estimate, so where that is not the whole
 * selection it says so, as the trend of an estimated total does.
 */
export function NutrientSupply() {
  const { t, lang } = useT();
  const scope = useDistrictScope();
  const query = useNutrients();
  const [nutrient, setNutrient] = useState<NutrientKey>("protein_g");
  const [method, setMethod] = useState<Method>("tracker");
  const supply = query.data?.supply.find((s) => s.method === method);
  const rows = (supply?.months ?? [])
    .filter((m) => m.people[nutrient] != null)
    .map((m) => ({
      month: m.month,
      people: m.people[nutrient],
      districts: m.districts,
      borrowed: m.borrowed,
    }));
  const average = supply?.people[nutrient];
  const approx = (v: number) => `≈${formatApprox(v, lang)}`;

  const total = scope.input.districts.length;
  const { counts, partial, most, average: averageDistricts, covered } = districtCounts(rows, total);
  const share = query.data?.districtMonths ? covered / query.data.districtMonths : 1;
  const coverage = rows.length > 0 && share < 1 ? { least: share, most: share } : null;
  const nutrients = NUTRIENT_KEYS.map((n) => ({ value: n, label: nutrientName(t, n) }));

  return (
    <ChartCard
      id="nutrient-supply"
      title={t("title-nutrient-supply")}
      description={[
        average != null
          ? t("text-nutrient-supply-average", {
              people: approx(average),
              nutrient: midSentence(nutrientName(t, nutrient)),
            })
          : t("text-nutrient-supply-description"),
        partial && t("text-districts-average", { average: averageDistricts, total }),
      ]
        .filter(Boolean)
        .join(" · ")}
      info="info-nutrient-supply"
      action={
        query.data?.available && (
          <div className="flex flex-wrap items-center justify-end gap-1 print:hidden">
            <MethodToggle value={method} onChange={setMethod} source="nutrient_supply" />
            <Select
              items={nutrients}
              value={nutrient}
              onValueChange={(next) => {
                if (!next || next === nutrient) return;
                trackEvent("filter_metric_change", {
                  metric: next,
                  control_source: "nutrient_supply",
                });
                setNutrient(next as NutrientKey);
              }}
            >
              <SelectTrigger size="sm" aria-label={t("text-nutrient")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {nutrients.map((n) => (
                  <SelectItem key={n.value} value={n.value}>
                    {n.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )
      }
      download={(supply?.months ?? []).map((m) => ({
        month: m.month,
        method,
        estimated_catch_kg: m.estimated_kg,
        districts_estimated: m.districts,
        ...Object.fromEntries(NUTRIENT_KEYS.map((n) => [`people_a_day_${n}`, m.people[n]])),
      }))}
      footer={
        (coverage || partial) && (
          <>
            {coverage && (
              <div>
                <CoverageBadge coverage={coverage} single={total === 1} />
              </div>
            )}
            {partial && <p>{t("text-coverage-counts", { most, total })}</p>}
          </>
        )
      }
    >
      <ChartGate
        query={query}
        isEmpty={rows.length < 2}
        emptyDescription={
          query.data?.available === false
            ? t("text-nutrients-not-published")
            : t("text-nutrient-supply-empty")
        }
      >
        <ChartContainer
          config={{ people: { label: t("text-people-a-day"), color: METHOD_COLOR[method] } }}
          className={`aspect-auto w-full ${CHART_HEIGHT}`}
        >
          <LineChart accessibilityLayer data={rows} margin={{ right: 12 }}>
            <CartesianGrid vertical={false} />
            <XAxis
              {...monthAxis(lang)}
              {...(partial && {
                height: 44,
                tick: (props: XAxisTickContentProps) => (
                  <CoverageTick {...props} lang={lang} counts={counts} total={total} />
                ),
              })}
            />
            <YAxis
              tickLine={false}
              axisLine={false}
              width={48}
              tickFormatter={(v: number) => formatTick(v, lang)}
            />
            <ChartTooltip
              content={
                <ChartTooltipContent
                  labelFormatter={monthTooltipLabel(lang)}
                  formatter={(value, _name, item) => {
                    const row = item.payload as { districts: number; borrowed: boolean };
                    const line = `${approx(Number(value))} · ${t("text-n-districts", { count: row.districts })}`;
                    return row.borrowed ? `${line} · ${t("text-nutrient-mix-borrowed")}` : line;
                  }}
                />
              }
            />
            <Line dataKey="people" stroke="var(--color-people)" strokeWidth={2} dot={{ r: 3 }} />
          </LineChart>
        </ChartContainer>
      </ChartGate>
    </ChartCard>
  );
}

const TOP_SPECIES = 12;

/** The most-landed species and the people's daily needs a kg of each meets, nutrient by nutrient. */
export function SpeciesNutrients() {
  const { t, lang } = useT();
  const query = useNutrients();
  const name = useSpeciesName();
  const rows = useMemo(
    () =>
      (query.data?.species ?? []).slice(0, TOP_SPECIES).map((s) => ({
        label: name(s.taxon) || t("text-unknown"),
        sub: name(s.taxon) !== s.taxon ? s.taxon : null,
        share: s.share,
        people: perKg(s.content),
      })),
    [query.data, name, t],
  );

  return (
    <ChartCard
      id="species-nutrients"
      title={t("title-species-nutrients")}
      description={t("text-species-nutrients-description", { species: TOP_SPECIES })}
      info="info-species-nutrients"
      download={(query.data?.species ?? []).map((s) => ({
        taxon: s.taxon,
        recorded_catch_kg: s.catch_kg,
        share_pct: s.share,
        ...Object.fromEntries(NUTRIENT_KEYS.map((n) => [`${n}_per_100g`, s.content[n]])),
      }))}
    >
      <ChartGate
        query={query}
        isEmpty={!query.data?.available || !rows.length}
        emptyDescription={emptyText(t, query.data?.available)}
      >
        <NutrientTable rows={rows} first={t("text-species")} lang={lang} />
      </ChartGate>
    </ChartCard>
  );
}

type NutrientRow = {
  label: string;
  sub?: string | null;
  share: number | null;
  people: People;
};
const nutrientColumn = createColumnHelper<typeof features, NutrientRow>();

/** A heat table of people's daily needs met per kg: one row per species or habitat, one column per nutrient. */
function NutrientTable({
  rows,
  first,
  lang,
}: {
  rows: NutrientRow[];
  first: string;
  lang: string;
}) {
  const { t } = useT();
  const columns = useMemo(
    () =>
      nutrientColumn.columns([
        nutrientColumn.accessor("label", {
          header: first,
          cell: ({ row }) => (
            <>
              <div className="max-w-56 truncate font-medium">{row.original.label}</div>
              {row.original.sub && (
                <div className="max-w-56 truncate text-xs text-muted-foreground italic">
                  {row.original.sub}
                </div>
              )}
            </>
          ),
        }),
        nutrientColumn.accessor("share", {
          header: () => <span className="block text-right">{t("text-share-of-catch")}</span>,
          cell: ({ getValue }) => (
            <span className="block text-right tabular-nums">{formatPercent(getValue(), lang)}</span>
          ),
        }),
        ...NUTRIENT_KEYS.map((n) => {
          const range = valueRange(rows.flatMap((r) => r.people[n] ?? []));
          return nutrientColumn.accessor((row) => row.people[n], {
            id: n,
            header: () => <span className="block text-center">{nutrientName(t, n)}</span>,
            cell: ({ getValue }) => (
              <span className="block text-center">
                <HeatCell
                  value={getValue()}
                  min={range.min}
                  max={range.max}
                  label={formatNumber(getValue(), lang)}
                />
              </span>
            ),
          });
        }),
      ]),
    [rows, first, t, lang],
  );
  const table = useTable({ features, data: rows, columns });
  return <DataTable table={table} />;
}

/** The people's daily needs a kg from each habitat meets: the nutrients of what each habitat lands. */
export function HabitatNutrients() {
  const { t, lang } = useT();
  const scope = useDistrictScope();
  const query = api.summaries.habitatComposition.useQuery(scope.input, scope.options);
  const habitats = query.data?.nutrients.habitats;
  const rows = useMemo(
    () =>
      (habitats ?? []).map((h) => ({
        label: habitatLabel(t, h.habitat),
        share: h.share,
        people: perKg(h.content),
      })),
    [habitats, t],
  );

  return (
    <ChartCard
      id="habitat-nutrients"
      title={t("title-habitat-nutrients")}
      description={t("text-habitat-nutrients-description")}
      info="info-habitat-nutrients"
      download={(habitats ?? []).map((h) => ({
        habitat: h.habitat,
        recorded_catch_kg: h.catch_kg,
        ...Object.fromEntries(NUTRIENT_KEYS.map((n) => [`${n}_per_100g`, h.content[n]])),
      }))}
    >
      <ChartGate
        query={query}
        isEmpty={!rows.length}
        emptyDescription={t(
          query.data?.nutrients.available === false
            ? "text-nutrients-not-published"
            : "text-habitats-not-recorded",
        )}
      >
        <NutrientTable rows={rows} first={t("text-habitat")} lang={lang} />
      </ChartGate>
    </ChartCard>
  );
}
