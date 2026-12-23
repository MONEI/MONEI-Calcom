import type { PageLanguage } from "../language.ts";

const MAX_TITLE_LENGTH = 100;

/** Why we decline a booking, as the booker reads it in Cal.com's mail. */
type DeclineReason = "unpaid" | "too_many";

const texts: Record<PageLanguage, { payBy: string } & Record<DeclineReason, string>> = {
  es: {
    payBy: "paga antes del",
    unpaid: "No hemos recibido el pago a tiempo.",
    too_many: "Hoy no se pueden enviar más enlaces de pago. Vuelve a reservar mañana.",
  },
  ca: {
    payBy: "paga abans del",
    unpaid: "No hem rebut el pagament a temps.",
    too_many: "Avui no es poden enviar més enllaços de pagament. Torna a reservar demà.",
  },
  en: {
    payBy: "pay by",
    unpaid: "We did not receive the payment in time.",
    too_many: "No more payment links can be sent today. Book again tomorrow.",
  },
  fr: {
    payBy: "payez avant le",
    unpaid: "Nous n'avons pas reçu le paiement à temps.",
    too_many: "Aucun autre lien de paiement ne peut être envoyé aujourd'hui. Réservez à nouveau demain.",
  },
  pt: {
    payBy: "pague até",
    unpaid: "Não recebemos o pagamento a tempo.",
    too_many: "Hoje não é possível enviar mais links de pagamento. Reserve de novo amanhã.",
  },
};

function formatTime(time: number, language: PageLanguage, timeZone: string) {
  const options = { dateStyle: "medium", timeStyle: "short" } as const;
  try {
    return new Intl.DateTimeFormat(language, { ...options, timeZone }).format(time);
  } catch {
    // Cal.com passes on the time zone that the booking request had.
    return `${new Intl.DateTimeFormat(language, { ...options, timeZone: "UTC" }).format(time)} UTC`;
  }
}

/**
 * MONEI refuses a description with a link, and takes a host name with a path or a query for one. This
 * also finds text that is none, which costs only the title.
 */
function hasLink(text: string) {
  const plain = text
    .normalize("NFKC")
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .replaceAll("\\", "/");
  return /:\/\/|www\.|\S\.[^\s/?]+[/?]/i.test(plain);
}

/** What the booker pays for, on the MONEI page and in its mail: the title, the start and the deadline. */
export function buildDescription(
  { title, start, deadlineAt }: { title: string; start: number; deadlineAt: number },
  { timeZone, language }: { timeZone: string; language: PageLanguage },
) {
  const build = (name: string) =>
    [
      name,
      formatTime(start, language, timeZone),
      `${texts[language].payBy} ${formatTime(deadlineAt, language, timeZone)}`,
    ].join(" · ");
  const description = build([...title.trim()].slice(0, MAX_TITLE_LENGTH).join(""));
  return hasLink(description) ? build("Cal.com") : description;
}

export function getDeclineReason(reason: DeclineReason, language: PageLanguage) {
  return texts[language][reason];
}
