import { useT } from "@/i18n/use-lang";
import { activeCountry } from "@/config/countryConfig";
import { SwatchToggle } from "@/components/filters/swatch-toggle";
import { trackEvent } from "@/lib/analytics";
import { methodsOf, type Method } from "@repo/domain/metrics";
import { METHOD_COLOR } from "@/lib/dashboard/metrics";

/**
 * Which method's estimates a view that shows one at a time draws (the district
 * map, the seasonality table, the nutrient supply), each choice keyed by its line
 * colour; nothing for a country with the GPS tracker method alone.
 */
export function MethodToggle({
  value,
  onChange,
  source,
}: {
  value: Method;
  onChange: (method: Method) => void;
  /** The view, for analytics (ANALYTICS.md). */
  source: "district_map" | "seasonality" | "nutrient_supply";
}) {
  const { t } = useT();
  const methods = methodsOf(activeCountry);
  if (methods.length < 2) return null;
  return (
    <SwatchToggle
      label={t("text-method")}
      value={value}
      options={methods.map((m) => ({
        value: m,
        label: t(`text-method-${m}-short`),
        color: METHOD_COLOR[m],
      }))}
      onChange={(method) => {
        trackEvent("filter_method_change", { method, control_source: source });
        onChange(method);
      }}
    />
  );
}
