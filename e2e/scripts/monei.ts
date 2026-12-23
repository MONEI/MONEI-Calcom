/** The status of a payment, from the route that the MONEI payment page uses. It needs no key. */
export async function readPaymentStatus(paymentId: string) {
  const response = await fetch(`https://api.monei.com/v1/payments/${encodeURIComponent(paymentId)}/client-get`, {
    headers: { accept: "application/json", "user-agent": "MONEI/Calcom/e2e" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`MONEI answered ${response.status} for a payment`);
  return ((await response.json()) as { status: string }).status;
}
