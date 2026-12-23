/** Why we do not do what the merchant asked: the HTTP status and a text for them. */
export type Refusal = { status: number; error: string };

export const disconnectedRefusal: Refusal = {
  status: 409,
  error: "This connection was disconnected. Sign in with Cal.com again.",
};
