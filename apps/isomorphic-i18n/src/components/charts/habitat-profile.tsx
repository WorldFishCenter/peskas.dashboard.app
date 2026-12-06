import { useMemo, useState } from "react";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { Badge } from "@workspace/ui/components/badge";
import { ToggleGroup, ToggleGroupItem } from "@workspace/ui/components/toggle-group";
import { FEW_LANDINGS } from "@repo/domain/metrics";
import { useT } from "@/i18n/use-lang";
import { ChartCard } from "@/components/charts/chart-card";
import { ChartGate } from "@/components/charts/chart-state";
import { HeatCell } from "@/components/charts/heat-cell";
import { BarCell } from "@/components/charts/inline-bars";
import { WarningIcon } from "@/components/charts/warning-icon";
import { DataTable } from "@/components/data-table/data-table";
import { CHOSEN } from "@/components/filters/toggle-states";
import { trackEvent } from "@/lib/analytics";
import {
  formatNumber,
  formatPercent,
  gearLabel,
  habitatLabel,
  landingsCount,
} from "@/lib/dashboard/format";
import { metricUnit } from "@/lib/dashboard/metrics";
import { mainTaxa, useSpeciesName } from "@/lib/dashboard/species";
import { useDistrictScope } from "@/store/filters";
import { api } from "@/trpc/react";

const features = tableFeatures({});
type ProfileRow = {
  habitat: string;
  landings: number;
  share: number;
  cpue: number | null;
  rpue: number | null;
  main: (string | null)[];
};
const profileColumn = createColumnHelper<typeof features, ProfileRow>();

/** A column header with its unit beside it, as the gear profile writes it. */
function WithUnit({ label, unit }: { label: string; unit?: string | null }) {
  return (
    <span className="whitespace-normal">
      {label} {unit && <span className="font-normal text-muted-foreground">({unit})</span>}
    </span>
  );
}

/**
 * Every habitat fished in one row, most-fished first: how often it is fished, what a fisher
 * catches and earns there per hour, and its main species, as the gear profile reads a gear.
 */
export function HabitatProfile() {
  const { t, lang } = useT();
  const scope = useDistrictScope();
  const habitats = api.summaries.byHabitat.useQuery(scope.input, scope.options);
  const composition = api.summaries.habitatComposition.useQuery(scope.input, scope.options);
  // The scope line's own query: the landings in scope, recorded habitat or not.
  const surveyed = api.summaries.coverage.useQuery(scope.input, scope.options).data?.landings;
  const name = useSpeciesName();

  const rows = useMemo(() => {
    const all = habitats.data?.habitats ?? [];
    const total = all.reduce((sum, h) => sum + h.landings, 0);
    const main = mainTaxa(composition.data?.rows);
    return all.map((h) => ({
      ...h,
      share: total ? (100 * h.landings) / total : 0,
      main: main(h.habitat),
    }));
  }, [habitats.data, composition.data]);
  const recorded = rows.reduce((sum, r) => sum + r.landings, 0);

  const columns = useMemo(() => {
    const max = (key: "share" | "cpue" | "rpue") => Math.max(0, ...rows.map((r) => r[key] ?? 0));
    const thin = (r: ProfileRow) => r.landings < FEW_LANDINGS;
    return profileColumn.columns([
      profileColumn.accessor("habitat", {
        header: t("text-habitat"),
        cell: ({ row }) => (
          <div className="whitespace-nowrap">
            <div className="font-medium">{habitatLabel(t, row.original.habitat)}</div>
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              {thin(row.original) && <WarningIcon label={t("text-scope-few-landings")} />}
              {landingsCount(t, lang, row.original.landings)}
            </div>
          </div>
        ),
      }),
      ...(
        [
          ["share", <WithUnit key="share" label={t("text-share-of-landings")} />, formatPercent],
          [
            "cpue",
            <WithUnit
              key="cpue"
              label={t("text-catch-per-hour")}
              unit={metricUnit(t, "mean_cpue")}
            />,
            formatNumber,
          ],
          [
            "rpue",
            <WithUnit
              key="rpue"
              label={t("text-revenue-per-hour")}
              unit={metricUnit(t, "mean_rpue")}
            />,
            formatNumber,
          ],
        ] as const
      ).map(([key, header, format]) =>
        profileColumn.accessor(key, {
          header: () => header,
          cell: ({ row, getValue }) => (
            <BarCell
              value={getValue()}
              max={max(key)}
              label={format(getValue(), lang)}
              faded={thin(row.original)}
            />
          ),
        }),
      ),
      profileColumn.accessor("main", {
        header: t("text-main-catch"),
        cell: ({ getValue }) => (
          <span className="flex flex-wrap gap-1">
            {getValue().map((taxon) => (
              <Badge key={taxon ?? "none"} variant="secondary" title={taxon ?? undefined}>
                {name(taxon) || t("text-unknown")}
              </Badge>
            ))}
          </span>
        ),
      }),
    ]);
  }, [rows, t, lang, name]);
  const table = useTable({ features, data: rows, columns });

  return (
    <ChartCard
      id="habitat-profile"
      title={t("title-habitat-profile")}
      description={t("text-habitat-profile-description", { landings: FEW_LANDINGS })}
      info="info-habitat-profile"
      download={rows.map((r) => ({
        habitat: r.habitat,
        landings: r.landings,
        share_of_landings_pct: r.share,
        cpue: r.cpue,
        rpue: r.rpue,
        main_species: r.main.join("; "),
      }))}
      footer={
        recorded > 0 &&
        surveyed != null &&
        surveyed > 0 &&
        t("text-habitat-recorded-share", {
          pct: formatPercent(Math.min(100, (100 * recorded) / surveyed), lang),
        })
      }
    >
      <ChartGate
        query={habitats}
        isEmpty={!rows.length}
        emptyDescription={t(
          habitats.data?.available === false
            ? "text-habitats-not-published"
            : "text-habitats-not-recorded",
        )}
      >
        <DataTable
          table={table}
          rowClassName={(r) => (r.landings < FEW_LANDINGS ? "text-muted-foreground" : undefined)}
        />
      </ChartGate>
    </ChartCard>
  );
}

const TOP_GEARS = 6;
type Rate = "cpue" | "rpue";
type MatrixRow = { habitat: string };
const matrixColumn = createColumnHelper<typeof features, MatrixRow>();

/** Catch or earnings per fisher-hour of each gear in each habitat, on one tint scale. */
export function HabitatGearMatrix() {
  const { t, lang } = useT();
  const scope = useDistrictScope();
  const query = api.summaries.byHabitat.useQuery(scope.input, scope.options);
  const [rate, setRate] = useState<Rate>("cpue");

  const { habitats, cells, columns } = useMemo(() => {
    const all = query.data?.cells ?? [];
    const landingsOf = new Map<string | null, number>();
    for (const c of all) landingsOf.set(c.gear, (landingsOf.get(c.gear) ?? 0) + c.landings);
    const gears = [...landingsOf]
      .sort((a, b) => b[1] - a[1])
      .slice(0, TOP_GEARS)
      .map(([gear]) => gear);
    // A pair resting on few landings is left blank rather than coloured like a solid one.
    const cells = new Map(
      all
        .filter((c) => c.landings >= FEW_LANDINGS)
        .map((c) => [`${c.habitat}|${c.gear}`, c] as const),
    );
    const max = Math.max(
      0,
      ...[...cells.values()].map((c) => c[rate]).filter((v): v is number => v != null),
    );
    return {
      habitats: (query.data?.habitats ?? [])
        .map((h) => ({ habitat: h.habitat }))
        .filter(({ habitat }) => gears.some((g) => cells.has(`${habitat}|${g}`))),
      cells,
      columns: matrixColumn.columns([
        matrixColumn.accessor("habitat", {
          header: t("text-habitat"),
          cell: ({ getValue }) => (
            <span className="font-medium">{habitatLabel(t, getValue())}</span>
          ),
        }),
        ...gears.map((g) =>
          matrixColumn.accessor((row) => cells.get(`${row.habitat}|${g}`) ?? null, {
            id: g ?? "none",
            header: () => (
              <span className="block text-center">{gearLabel(g, t("text-unknown"))}</span>
            ),
            cell: ({ getValue }) => {
              const cell = getValue();
              const value = cell?.[rate] ?? null;
              return (
                value != null && (
                  <span className="block text-center">
                    <HeatCell
                      value={value}
                      min={0}
                      max={max}
                      label={formatNumber(value, lang)}
                      title={landingsCount(t, lang, cell!.landings)}
                    />
                  </span>
                )
              );
            },
          }),
        ),
      ]),
    };
  }, [query.data, rate, t, lang]);
  const table = useTable({ features, data: habitats, columns });

  return (
    <ChartCard
      id="habitat-gear"
      title={t("title-habitat-gear")}
      description={t("text-habitat-gear-description", { landings: FEW_LANDINGS })}
      info={{
        what: t("info-habitat-gear-what"),
        how: t("info-habitat-gear-how"),
        limits: t("info-habitat-gear-limits", { landings: FEW_LANDINGS }),
      }}
      action={
        <ToggleGroup
          variant="outline"
          size="sm"
          spacing={0}
          className="print:hidden"
          aria-label={t("text-measure")}
          value={[rate]}
          onValueChange={(value) => {
            const next = value[0] as Rate | undefined;
            if (!next || next === rate) return;
            trackEvent("filter_metric_change", { metric: next, control_source: "habitat_gear" });
            setRate(next);
          }}
        >
          <ToggleGroupItem value="cpue" className={CHOSEN}>
            {t("text-catch-per-hour")}
          </ToggleGroupItem>
          <ToggleGroupItem value="rpue" className={CHOSEN}>
            {t("text-revenue-per-hour")}
          </ToggleGroupItem>
        </ToggleGroup>
      }
      download={(query.data?.cells ?? []).map((c) => ({
        habitat: c.habitat,
        gear: c.gear,
        landings: c.landings,
        cpue: c.cpue,
        rpue: c.rpue,
      }))}
    >
      <ChartGate
        query={query}
        isEmpty={!cells.size}
        emptyDescription={t(
          query.data?.available === false
            ? "text-habitats-not-published"
            : "text-habitats-not-recorded",
        )}
      >
        <DataTable table={table} />
      </ChartGate>
    </ChartCard>
  );
}
