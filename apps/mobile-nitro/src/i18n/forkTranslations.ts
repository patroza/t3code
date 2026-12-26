// apps/mobile's fork catalogs (scripts/fork-i18n.ts), which hold this app's fork strings too.
const FORK_CATALOGS: Readonly<Record<string, () => Promise<{ readonly default: unknown }>>> = {
  es: () =>
    import("../../../mobile/src/i18n/fork-translations/es.json", { with: { type: "json" } }),
  zh: () =>
    import("../../../mobile/src/i18n/fork-translations/zh.json", { with: { type: "json" } }),
  "pt-BR": () =>
    import("../../../mobile/src/i18n/fork-translations/pt-BR.json", { with: { type: "json" } }),
  fr: () =>
    import("../../../mobile/src/i18n/fork-translations/fr.json", { with: { type: "json" } }),
  de: () =>
    import("../../../mobile/src/i18n/fork-translations/de.json", { with: { type: "json" } }),
  ja: () =>
    import("../../../mobile/src/i18n/fork-translations/ja.json", { with: { type: "json" } }),
  ko: () =>
    import("../../../mobile/src/i18n/fork-translations/ko.json", { with: { type: "json" } }),
  pl: () =>
    import("../../../mobile/src/i18n/fork-translations/pl.json", { with: { type: "json" } }),
  ru: () =>
    import("../../../mobile/src/i18n/fork-translations/ru.json", { with: { type: "json" } }),
  sv: () =>
    import("../../../mobile/src/i18n/fork-translations/sv.json", { with: { type: "json" } }),
};

type LoadTranslations = (locale: string) => Promise<unknown>;

/** Adds the fork catalog to each locale upstream's loader returns. */
export const withForkTranslations =
  (load: LoadTranslations): LoadTranslations =>
  async (locale) =>
    Object.assign({}, await load(locale), (await FORK_CATALOGS[locale]?.())?.default);
