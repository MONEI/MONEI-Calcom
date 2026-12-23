import type { PayPage } from "../bookings/bookingPayments.ts";
import type { PageLanguage } from "../language.ts";

/** The pages that we show. For `booking` the booker goes to Cal.com. */
export type ShownPage = Exclude<PayPage["page"], "booking">;

type PageText = { title: string; message: string };

export const payButtons: Record<PageLanguage, { pay: string; retry: string; reload: string }> = {
  es: { pay: "Pagar", retry: "Intentar de nuevo", reload: "Volver a comprobar" },
  ca: { pay: "Pagar", retry: "Torna-ho a provar", reload: "Torna a comprovar" },
  en: { pay: "Pay", retry: "Try again", reload: "Check again" },
  fr: { pay: "Payer", retry: "Réessayer", reload: "Vérifier à nouveau" },
  pt: { pay: "Pagar", retry: "Tentar novamente", reload: "Verificar novamente" },
};

/** No text says that a payment failed: one that ended unpaid can still succeed late. */
export const payTexts: Record<PageLanguage, Record<ShownPage, PageText>> = {
  es: {
    pay: { title: "Tu reserva está pendiente de pago", message: "Paga para confirmar tu reserva." },
    retry: {
      title: "Tu reserva está pendiente de pago",
      message: "Todavía no hemos recibido el pago. Puedes intentarlo de nuevo.",
    },
    processing: {
      title: "Estamos comprobando el pago",
      message: "Puede tardar unos minutos. No pagues otra vez.",
    },
    closed: {
      title: "Ya no se puede pagar esta reserva",
      message:
        "El plazo de pago ha terminado, la reserva está cancelada o ha habido demasiados intentos de pago. Si ya has pagado, contacta con quien ofrece la cita.",
    },
    paused: {
      title: "Pagos en pausa",
      message: "Ahora no se puede pagar esta reserva. Contacta con quien ofrece la cita.",
    },
    unavailable: {
      title: "No podemos comprobar el pago",
      message: "Vuelve a intentarlo más tarde. Si ya has pagado, no pagues otra vez.",
    },
    unknown: { title: "Reserva no encontrada", message: "Este enlace no es válido." },
  },
  ca: {
    pay: { title: "La teva reserva està pendent de pagament", message: "Paga per confirmar la reserva." },
    retry: {
      title: "La teva reserva està pendent de pagament",
      message: "Encara no hem rebut el pagament. Pots tornar-ho a provar.",
    },
    processing: {
      title: "Estem comprovant el pagament",
      message: "Pot trigar uns minuts. No paguis una altra vegada.",
    },
    closed: {
      title: "Ja no es pot pagar aquesta reserva",
      message:
        "El termini de pagament ha acabat, la reserva està cancel·lada o hi ha hagut massa intents de pagament. Si ja has pagat, contacta amb qui ofereix la cita.",
    },
    paused: {
      title: "Pagaments en pausa",
      message: "Ara no es pot pagar aquesta reserva. Contacta amb qui ofereix la cita.",
    },
    unavailable: {
      title: "No podem comprovar el pagament",
      message: "Torna-ho a provar més tard. Si ja has pagat, no paguis una altra vegada.",
    },
    unknown: { title: "Reserva no trobada", message: "Aquest enllaç no és vàlid." },
  },
  en: {
    pay: { title: "Your booking is waiting for payment", message: "Pay to confirm your booking." },
    retry: {
      title: "Your booking is waiting for payment",
      message: "We have not received the payment yet. You can try again.",
    },
    processing: {
      title: "We are checking the payment",
      message: "This can take a few minutes. Do not pay again.",
    },
    closed: {
      title: "This booking can no longer be paid",
      message:
        "The time to pay is over, the booking was cancelled, or there were too many payment attempts. If you have already paid, contact the person you booked with.",
    },
    paused: {
      title: "Payments are paused",
      message: "This booking cannot be paid right now. Contact the person you booked with.",
    },
    unavailable: {
      title: "We cannot check the payment",
      message: "Try again later. If you have already paid, do not pay again.",
    },
    unknown: { title: "Booking not found", message: "This link is not valid." },
  },
  fr: {
    pay: { title: "Votre réservation est en attente de paiement", message: "Payez pour confirmer votre réservation." },
    retry: {
      title: "Votre réservation est en attente de paiement",
      message: "Nous n'avons pas encore reçu le paiement. Vous pouvez réessayer.",
    },
    processing: {
      title: "Nous vérifions le paiement",
      message: "Cela peut prendre quelques minutes. Ne payez pas une deuxième fois.",
    },
    closed: {
      title: "Cette réservation ne peut plus être payée",
      message:
        "Le délai de paiement est dépassé, la réservation est annulée ou il y a eu trop de tentatives de paiement. Si vous avez déjà payé, contactez la personne avec qui vous avez réservé.",
    },
    paused: {
      title: "Paiements en pause",
      message:
        "Cette réservation ne peut pas être payée pour le moment. Contactez la personne avec qui vous avez réservé.",
    },
    unavailable: {
      title: "Nous ne pouvons pas vérifier le paiement",
      message: "Réessayez plus tard. Si vous avez déjà payé, ne payez pas une deuxième fois.",
    },
    unknown: { title: "Réservation introuvable", message: "Ce lien n'est pas valide." },
  },
  pt: {
    pay: { title: "A sua reserva aguarda pagamento", message: "Pague para confirmar a sua reserva." },
    retry: {
      title: "A sua reserva aguarda pagamento",
      message: "Ainda não recebemos o pagamento. Pode tentar novamente.",
    },
    processing: {
      title: "Estamos a verificar o pagamento",
      message: "Pode demorar alguns minutos. Não pague outra vez.",
    },
    closed: {
      title: "Já não é possível pagar esta reserva",
      message:
        "O prazo de pagamento terminou, a reserva foi cancelada ou houve demasiadas tentativas de pagamento. Se já pagou, contacte a pessoa com quem fez a reserva.",
    },
    paused: {
      title: "Pagamentos em pausa",
      message: "De momento não é possível pagar esta reserva. Contacte a pessoa com quem fez a reserva.",
    },
    unavailable: {
      title: "Não conseguimos verificar o pagamento",
      message: "Tente novamente mais tarde. Se já pagou, não pague outra vez.",
    },
    unknown: { title: "Reserva não encontrada", message: "Este link não é válido." },
  },
};
