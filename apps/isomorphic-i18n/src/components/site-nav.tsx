import { useState } from "react";
import { MenuIcon } from "lucide-react";
import { Link, useLocation } from "react-router";
import { Button } from "@workspace/ui/components/button";
import {
  NavigationMenu,
  NavigationMenuContent,
  NavigationMenuItem,
  NavigationMenuLink,
  NavigationMenuList,
  NavigationMenuTrigger,
  navigationMenuTriggerStyle,
} from "@workspace/ui/components/navigation-menu";
import { Separator } from "@workspace/ui/components/separator";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@workspace/ui/components/sheet";
import { cn } from "@workspace/ui/lib/utils";
import { useLocalizedHref, useScopedHref, useT } from "@/i18n/use-lang";
import { activeCountry } from "@/config/countryConfig";
import { allPages, pages, type NavGroup } from "@/config/routes";
import { PeskasLogo, PeskasMark } from "@/components/peskas-logo";

const NAV_ITEMS = allPages.flatMap((p) =>
  p.nav ? [{ ...p.nav, introKey: p.introKey, href: p.path }] : [],
);

/** Nav items with their href (keeping the time range and districts) and whether they are the current page. */
function useNavItems() {
  const { pathname } = useLocation();
  const localized = useLocalizedHref();
  const scoped = useScopedHref();
  return NAV_ITEMS.map((item) => ({
    ...item,
    href: scoped(item.href),
    active: pathname === localized(item.href),
  }));
}

/** The nav's top-level entries in order: a page on its own, or a group where its first page is. */
function navEntries<T extends { group?: NavGroup }>(items: T[]) {
  const entries: { group?: NavGroup; items: T[] }[] = [];
  for (const item of items) {
    const entry = item.group && entries.find((e) => e.group === item.group);
    if (entry) entry.items.push(item);
    else entries.push({ group: item.group, items: [item] });
  }
  return entries;
}

export function Brand() {
  const { t } = useT();
  const scoped = useScopedHref();
  const countryName = t(`country-${activeCountry.countryCode}`, {
    defaultValue: activeCountry.countryName,
  });
  return (
    <Link to={scoped(pages.home.path)} className="flex shrink-0 items-center gap-2.5">
      {/* The full logo, or the mark alone in a phone's top bar; with the country it reads "Peskas Zanzibar".
          Beside the full logo the name drops 0.15em, onto the wordmark's baseline. */}
      <PeskasLogo className="hidden h-7 w-auto sm:block" />
      <PeskasMark className="h-7 w-auto sm:hidden" />
      <span className="text-base font-medium text-muted-foreground sm:translate-y-[0.15em]">
        {countryName}
      </span>
      {activeCountry.flagIconSrc && (
        <img src={activeCountry.flagIconSrc} alt="" width={24} height={16} className="rounded-sm" />
      )}
    </Link>
  );
}

/** The partner the dashboard is developed with, beside the brand; hovering shows the full line. */
export function Partner() {
  const { t } = useT();
  const { partner, countryCode } = activeCountry;
  return (
    <>
      <Separator orientation="vertical" className="data-vertical:h-6 data-vertical:self-center" />
      {/* Without a url the <a> is a placeholder, not a link (ZAFIRI has no website). */}
      <a
        href={partner.url}
        target="_blank"
        rel="noreferrer"
        title={t(`text-partner-${countryCode}`)}
        className="flex shrink-0 items-center gap-2"
      >
        {/* The logos are drawn for a light page, so they sit on white in dark mode too. */}
        {partner.logoSrc ? (
          <img src={partner.logoSrc} alt="" className="h-8 w-auto rounded-md bg-white p-0.5" />
        ) : (
          // No logo yet (DINAPA): the name stands in for it wherever the words below are hidden.
          <span aria-hidden className="text-sm font-semibold sm:hidden">
            {partner.name}
          </span>
        )}
        {/* No room for the words in a phone's top bar; screen readers still get them. */}
        <span className="sr-only grid leading-tight sm:not-sr-only">
          <span className="text-xs text-muted-foreground">{t("text-partner-with")}</span>
          <span className="text-sm font-semibold">{partner.name}</span>
        </span>
      </a>
    </>
  );
}

/** Desktop navigation: a link per page, the grouped pages in a dropdown each. */
export function MainNav() {
  const { t } = useT();
  return (
    <NavigationMenu className="hidden xl:flex">
      <NavigationMenuList>
        {navEntries(useNavItems()).map(({ group, items }) =>
          group ? (
            <NavigationMenuItem key={group}>
              <NavigationMenuTrigger
                className={cn(items.some((item) => item.active) && "bg-muted/50")}
                // A mouse click would pin the menu open; hover alone opens and closes it.
                onClick={(event) => {
                  if ((event.nativeEvent as PointerEvent).pointerType === "mouse")
                    event.preventBaseUIHandler();
                }}
              >
                {t(`nav-group-${group}`)}
              </NavigationMenuTrigger>
              <NavigationMenuContent>
                <ul className="grid w-96">
                  {items.map((item) => (
                    <li key={item.href}>
                      <NavigationMenuLink
                        render={<Link to={item.href} />}
                        active={item.active}
                        className="items-start"
                      >
                        <item.icon className="mt-0.5 shrink-0" />
                        <div className="flex flex-col gap-1">
                          <div className="leading-none font-medium">{t(item.labelKey)}</div>
                          <div className="line-clamp-2 text-muted-foreground">
                            {t(item.introKey)}
                          </div>
                        </div>
                      </NavigationMenuLink>
                    </li>
                  ))}
                </ul>
              </NavigationMenuContent>
            </NavigationMenuItem>
          ) : (
            items.map((item) => (
              <NavigationMenuItem key={item.href}>
                <NavigationMenuLink
                  render={<Link to={item.href} />}
                  active={item.active}
                  // Base UI marks the current link with a bare `data-active` attribute, which the
                  // component's own `data-[active=true]` style doesn't match; apply that style here.
                  className={cn(navigationMenuTriggerStyle(), "data-active:bg-muted/50")}
                >
                  {t(item.labelKey)}
                </NavigationMenuLink>
              </NavigationMenuItem>
            ))
          ),
        )}
      </NavigationMenuList>
    </NavigationMenu>
  );
}

/** Mobile navigation in a side sheet. */
export function MobileNav() {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const items = useNavItems();

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            className="xl:hidden print:hidden"
            aria-label={t("text-open-menu")}
          />
        }
      >
        <MenuIcon />
      </SheetTrigger>
      <SheetContent side="left" className="w-72">
        <SheetHeader>
          <SheetTitle className="sr-only">
            Peskas{" "}
            {t(`country-${activeCountry.countryCode}`, { defaultValue: activeCountry.countryName })}
          </SheetTitle>
          <Brand />
        </SheetHeader>
        <nav className="flex flex-col gap-4 px-4">
          {navEntries(items).map(({ group, items }) => (
            <div key={group ?? items[0]!.href} className="flex flex-col gap-1">
              {group && (
                <p className="px-2.5 text-xs font-medium text-muted-foreground">
                  {t(`nav-group-${group}`)}
                </p>
              )}
              {items.map((item) => (
                <Button
                  key={item.href}
                  variant={item.active ? "secondary" : "ghost"}
                  className="justify-start"
                  nativeButton={false}
                  render={<Link to={item.href} onClick={() => setOpen(false)} />}
                >
                  <item.icon data-icon="inline-start" />
                  {t(item.labelKey)}
                </Button>
              ))}
            </div>
          ))}
        </nav>
      </SheetContent>
    </Sheet>
  );
}
