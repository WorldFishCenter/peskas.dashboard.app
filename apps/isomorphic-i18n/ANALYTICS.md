# Analytics — Google Analytics 4

Each country is a separate Vercel project serving its own domain, so each one reports
into its own GA4 data stream. Nothing in the code inspects the hostname; the split is
driven entirely by per-deployment environment variables.

---

## How it works

The `country-head` plugin in `vite.config.ts` writes the `gtag.js` snippet into the
`<head>` of `index.html` at build time (Vite's `transformIndexHtml` hook). No React code
loads or configures the tag.

| Concern | Behaviour |
|---|---|
| Which property receives data | `VITE_GA_MEASUREMENT_ID`, set per Vercel project |
| Platform-wide roll-up | `VITE_GA_ROLLUP_ID`, optional, same value on every project |
| Country label on every event | `peskas_country` / `peskas_country_code`, read from `packages/domain/src/country.ts` |
| Page views on client-side navigation | Handled by GA4 enhanced measurement, not by app code |
| Local dev and preview deploys | Silent — no tag is written when no measurement ID is set |

### Why there is no `useEffect` page-view tracking

GA4 enhanced measurement already fires `page_view` on History API changes, which is how
React Router navigates. Sending our own `page_view` (or re-calling `gtag('config')`) on
route change **double-counts every navigation**. This is the single most common GA4 bug in
single-page apps, and it is why the app has no page-view code.

The trade-off: `page_title` is captured by GA4 at navigation time, which can occasionally
lag React's title update by a few hundred milliseconds. Use `page_location` / page path as
the reliable dimension in reports.

---

## Choosing the GA4 account structure

The application code is identical either way — one measurement ID per deployment. Pick
based on **who needs access to which numbers**.

### Option A — one property per country (recommended when partners get access)

Three GA4 properties, e.g. `Peskas Zanzibar`, `Peskas Kenya`, `Peskas Mozambique`.

- Fully siloed reports; no cross-contamination of totals, audiences, or conversions.
- Access control per country: a national fisheries partner can be granted their property
  without seeing the others.
- No built-in combined view — add the shared `VITE_GA_ROLLUP_ID` roll-up property
  (below) if you also want platform-wide numbers.

### Option B — one property, one web data stream per country

A single `Peskas` property with one stream per country domain.

- Platform-wide reporting for free; break down by the built-in `Stream name` or `Hostname`
  dimension, or by `peskas_country`.
- Simpler admin: one set of custom dimensions, retention settings, and audiences.
- Standard reports **blend all the countries by default**, so every country-specific
  report needs a filter or comparison applied.
- Access is all-or-nothing: anyone with property access sees every country.

### The roll-up property

Setting `VITE_GA_ROLLUP_ID` to the same value on every Vercel project makes
`gtag` mirror every event into a second property, giving Option A a combined view as well.
Break it down by `peskas_country`. Leave the variable empty to disable.

> The pre-existing measurement ID `G-R8LTN94QRZ` was hardcoded and shared by all countries,
> so its historical data is already blended. It is the natural candidate for the roll-up
> property if you adopt Option A.

---

## Per-deployment environment variables

Set these in each Vercel project, **Production environment only** so that preview
deployments do not pollute the reports.

| Variable | Zanzibar | Kenya | Mozambique | Timor-Leste |
|---|---|---|---|---|
| `VITE_GA_MEASUREMENT_ID` | that country's stream | that country's stream | that country's stream | that country's stream |
| `VITE_GA_ROLLUP_ID` | same on all four, or unset | same | same | same |
| `VITE_POSTHOG_KEY` | same on all four ([PostHog](#posthog)) | same | same | same |

All are read at build time, so **changing any value requires a
redeploy**, not just an env update. All are declared in the root `turbo.json` `env` list;
omitting them there would let Turborepo reuse one country's cached build for another.

---

## Required GA4 admin setup

Per data stream:

1. **Admin → Data streams → your stream → Enhanced measurement**: toggle on, and confirm
   **"Page changes based on browser history events"** is checked. Client-side navigation is
   not tracked without this.
2. **Admin → Data streams → Configure tag settings → Define internal traffic**: add a rule
   matching `*.vercel.app` so any preview traffic is classified as internal, then exclude
   internal traffic in the data filter.

Per property (including the roll-up — custom definitions are not shared between
properties):

3. **Admin → Custom definitions → Create custom dimension**, scope **Event**, for each
   parameter you want to report on: `peskas_country`, `peskas_country_code`, and the event
   parameters listed in the next section. GA4 only surfaces a custom parameter in reports
   once it is registered, and it does **not** backfill, so do this before you need the data.
   `district_count` is numeric and belongs on the **Custom metrics** tab instead, with unit
   **Standard**.

GA4 offers no import, copy, or bulk-create action for custom definitions, so rather than
repeating the list by hand in all four properties, run
[`scripts/ga4-custom-definitions.gs`](./scripts/ga4-custom-definitions.gs) — an Apps Script
that creates every definition through the Admin API. It is idempotent and defaults to a
dry run. Dimension display names are restricted to letters, digits, spaces and underscores
starting with a letter, and `parameterName` is immutable once created.

Note the built-in `Country` dimension is geographic (derived from IP) and is not the same
thing as `peskas_country`, which identifies the deployment. A user in Nairobi visiting the
Zanzibar dashboard has `Country = Kenya` and `peskas_country = Zanzibar`.

---

## Custom events

Fired through `trackEvent()` in `src/lib/analytics.ts`, which no-ops when the tag is not
loaded. Add new event names to the `AnalyticsEvent` union there so typos fail the build.

| Event | Parameters | Fired when |
|---|---|---|
| `filter_time_range_change` | `time_range` (`"3"`, `"6"`, `"12"`, `"all"`) | Time range picked in the page header |
| `filter_metric_change` | `metric`, `control_source` (`page` \| `district_widget` \| `district_species` \| `nutrient_supply` \| `habitat_gear`) | Metric picked: a tile on the catch or revenue page (`page`), a measure in the overview's district card (`district_widget`), recorded or ARTFISH catch in the species page's district table (`district_species`: `catch_kg` or `estimated_catch_tn_fao`), a nutrient in the nutrient supply chart (`nutrient_supply`: `protein_g`…`omega3_g`), or catch or revenue per hour in the habitat-by-gear table (`habitat_gear`: `cpue` or `rpue`) |
| `filter_method_change` | `method` (`tracker` \| `artfish`), `control_source` (`district_map` \| `seasonality` \| `nutrient_supply`) | Estimation method picked for the overview's district map, the seasonality table or the nutrient supply chart |
| `filter_district_change` | `action`, `district`, `peskas_region`, `district_count` | District selection changed |
| `map_basemap_change` | `basemap` (`satellite` \| `map`) | Basemap toggled on the grid map |
| `map_effort_range_toggle` | `effort_range`, `enabled` | Effort band toggled in the map info panel |
| `map_effort_layer_toggle` | `layer` (`bars` \| `grounds`), `enabled` | Effort bars or fishing-grounds layer toggled on the map |
| `chart_info_open` | `chart` | A chart's explanation (the ⓘ button) opened |
| `chart_download` | `chart` | A chart's data downloaded as CSV |

`filter_district_change.action` is one of `add`, `remove`, `clear`, `select_all`, `region_add` or
`region_remove`.
`district` is absent on region and clear actions; `peskas_region` is only present on region
actions.

Two parameter names avoid GA4 collisions deliberately. `control_source` is not `source`,
because `source` belongs to GA4's reserved UTM attribution family (`campaign`, `content`,
`medium`, `source`, `term`) and using it for custom data corrupts traffic-source reporting.
`peskas_region` is not `region`, because GA4 has a built-in geographic Region dimension and
ours means a fisheries region (Central / North / South).

Two deliberate choices in how these fire:

- **No event when nothing changed.** Re-picking the already-selected time range or metric,
  and deselecting the last remaining effort band (which the map rejects), are all
  suppressed. Without this the funnel is full of no-op "changes".
- **Nothing fires on mount, hydration, or navigation.** Only user gestures are tracked. In
  particular the time range, districts and metric read from the page address
  (`?months=12&d=Kati&metric=mean_rpue`, `store/filters.ts`) are not user actions.

Continuous interactions are intentionally not tracked: map pan/zoom
(`onViewStateChange`) and hover tooltips would each produce hundreds of events per session
and blow through GA4 event quotas.

### Chart ids

`chart_info_open` and `chart_download` carry the card's `id` (also the CSV file name), e.g.
`district-comparison`, `trend-mean_cpue`, `districts-mean_cpue`, `species-ranking`,
`district-species`, `district-species-estimate` (its ARTFISH option),
`length-frequency`, `caught-small`, `gear-profile`, `gear-species`, `vulnerability-bands`,
`species-status`, `coverage`, `nutrients-per-kg`, `nutrient-supply`, `species-nutrients`,
`habitat-profile`, `habitat-gear`, `habitat-nutrients`. Tiles' explanations fire `chart_info_open` with `headline-<metric>`
or `vulnerable-<name>`.

---

## Verifying a deployment

1. Open the production domain and navigate between a few dashboard pages.
2. GA4 → **Reports → Realtime**: confirm the visit appears in the expected property.
3. Confirm the navigation count matches the number of pages you visited. Double the
   expected number means a second GA snippet is present, or manual page-view tracking was
   reintroduced alongside enhanced measurement.
4. GA4 → **Admin → DebugView** (with the GA Debugger extension) to inspect that
   `peskas_country` is attached to events.

To check event wiring without a GA property, run the app with any placeholder measurement
ID and read the queue in the browser console — `trackEvent` pushes through gtag, so
`window.dataLayer.filter((e) => e[0] === 'event')` shows exactly what would be sent.

---

## PostHog

PostHog runs beside GA4 on the deployments where `VITE_POSTHOG_KEY` is set (Production
only, like the GA variables; read at build time, so a change needs a redeploy). A deployment
without it never downloads `posthog-js`. All the countries share one PostHog project, with
the same key on each Vercel project; tell them apart by the built-in Host or Current URL
property (`zanzibar.peskas.org`, `kenya.peskas.org`, `mozambique.peskas.org`; Timor-Leste's
address is not set yet, since `timor.peskas.org` still serves the Timor-Leste portal). It is
initialised in `src/main.tsx` against the EU cloud (`eu.i.posthog.com`) and records page
views (client-side navigations included), clicks and, if turned on in the PostHog project,
session replays. `trackEvent()` sends every custom event above to PostHog as well, with the
same name and parameters, so no PostHog admin setup is needed for them.

Crashes the app catches itself go to PostHog's error tracking through `trackError()` (same
file): the route's error page (`RouteError`, `src/router.tsx`) and a chart that fails to draw
(`RenderGuard`, `components/charts/chart-state.tsx`). React keeps those from `window.onerror`,
so PostHog's exception autocapture (a project setting, off for now) would miss them.

Session replay masks every form input by default. The dashboard has no sign-in and asks
for no personal data, so nothing else is masked. Like the GA tag, PostHog loads without a
consent banner and sets its own cookie.

---

## Not implemented

- **Cookie consent / Consent Mode v2.** The tag currently loads unconditionally. Users are
  primarily in TZ/KE/MZ, but EU-based funders and researchers do visit these dashboards. If
  consent is required, add `gtag('consent', 'default', ...)` as the first line of the init
  script in `vite.config.ts` (`countryHead`) — it must run before `gtag('config')` to take effect.
- **Cross-domain tracking.** Deliberately absent: the country dashboards are separate sites
  and a user is never expected to travel between them in one session. Enabling the domain
  linker would merge their sessions.
