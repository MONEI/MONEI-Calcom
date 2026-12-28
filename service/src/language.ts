const pageLanguages = ["es", "ca", "en", "fr", "pt"] as const;

export type PageLanguage = (typeof pageLanguages)[number];

function isPageLanguage(value: string | null | undefined): value is PageLanguage {
  return pageLanguages.includes(value as PageLanguage);
}

/** The locale for `Intl`: plain `pt` is Brazilian Portuguese there, and our texts are European. */
export function getLocale(language: PageLanguage) {
  return language === "pt" ? "pt-PT" : language;
}

/** Our language for a language tag of Cal.com, else `en`. */
export function pickCalcomLanguage(tag: string | undefined): PageLanguage {
  const code = tag?.split(/[-_]/)[0]?.toLowerCase();
  return isPageLanguage(code) ? code : "en";
}

function parseAcceptLanguage(header: string) {
  return header
    .split(",")
    .map((entry) => {
      const [tag = "", ...params] = entry.trim().split(";");
      const q = params.map((param) => /^\s*q=([\d.]+)\s*$/.exec(param)?.[1]).find(Boolean);
      return { language: tag.trim().split("-")[0].toLowerCase(), quality: q ? Number(q) : 1 };
    })
    .filter(({ quality }) => quality > 0)
    .sort((a, b) => b.quality - a.quality);
}

/** The best supported `Accept-Language` choice, else `es`. */
export function pickPageLanguage(acceptLanguage: string | null): PageLanguage {
  const accepted = parseAcceptLanguage(acceptLanguage ?? "").find((choice) =>
    isPageLanguage(choice.language),
  );
  return (accepted?.language as PageLanguage | undefined) ?? "es";
}
