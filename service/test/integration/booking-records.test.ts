import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { expect, it, vi } from "vitest";
import { useApiServer } from "./apiServer.ts";
import { bookingFields, seedPayment } from "./rows.ts";

const { ctx, table, connections, patchRow, patchConnection, seedSignIn } = useApiServer();
const { bookings, payments } = ctx;

/** AWS's answer to the first `count` transactions while another one holds the connection. */
function mockConflicts(count: number) {
  const client = table.getDocumentClient();
  const send = client.send.bind(client) as (command: unknown) => Promise<unknown>;
  const conflicts = { sent: 0 };
  vi.spyOn(client, "send").mockImplementation((async (command: unknown) => {
    if (command instanceof TransactWriteCommand && conflicts.sent < count) {
      conflicts.sent += 1;
      throw new TransactionCanceledException({
        message: "Transaction cancelled",
        CancellationReasons: [{ Code: "TransactionConflict" }, { Code: "None" }],
        $metadata: {},
      });
    }
    return send(command);
  }) as typeof client.send);
  return conflicts;
}

// Every create and mark writes the connection's `keySeq`, so DynamoDB cancels the ones that overlap.
it("writes 5 parallel creates and marks of one connection, each with its keySeq step", async () => {
  const { connectionId } = await seedSignIn();
  await bookings.create(connectionId, "bkMark1", bookingFields);
  await bookings.create(connectionId, "bkMark2", bookingFields);
  await seedPayment(ctx, connectionId, "pay-mark");
  const before = (await connections.get(connectionId))?.keySeq ?? NaN;
  // DynamoDB Local runs transactions one by one, so the first try of each gets AWS's conflict here.
  const conflicts = mockConflicts(5);

  const outcomes = await Promise.all([
    bookings.create(connectionId, "bkNew1", bookingFields),
    bookings.create(connectionId, "bkNew2", bookingFields),
    bookings.markDue(connectionId, "bkMark1"),
    bookings.markDue(connectionId, "bkMark2"),
    payments.markDue(connectionId, "pay-mark"),
  ]);

  expect(conflicts.sent).toBe(5);
  expect(outcomes).toEqual(["written", "written", "written", "written", "written"]);
  expect((await connections.get(connectionId))?.keySeq).toBe(before + 5);
  expect(await bookings.get(connectionId, "bkNew2")).toMatchObject({ state: "pending", markSeq: 0 });
  expect(await bookings.get(connectionId, "bkMark2")).toMatchObject({ markSeq: 1 });
  expect(await payments.get(connectionId, "pay-mark")).toMatchObject({ markSeq: 1, duePK: `DUE#${connectionId}` });
});

// "unchanged" would read as "nothing to do", and MONEI would not send the paid callback again.
it("throws on a mark that keeps losing to other transactions", async () => {
  const { connectionId } = await seedSignIn();
  await seedPayment(ctx, connectionId, "pay-busy");
  mockConflicts(Infinity);

  await expect(payments.markDue(connectionId, "pay-busy")).rejects.toMatchObject({
    name: "TransactionCanceledException",
  });
});

// A replayed webhook or callback on an ended row would bring it back to the sweep, or restart a refund.
it("leaves an ended booking, a payment in refund and an unknown id alone", async () => {
  const { connectionId } = await seedSignIn();
  await bookings.create(connectionId, "bkEnded", bookingFields);
  await patchRow(connectionId, "BK#bkEnded", { state: "closed_unpaid" });
  await seedPayment(ctx, connectionId, "pay-refund");
  await patchRow(connectionId, "PAY#pay-refund", { refund: "refunded" });
  const keySeq = (await connections.get(connectionId))?.keySeq;

  expect(await bookings.markDue(connectionId, "bkEnded")).toBe("unchanged");
  expect(await payments.markDue(connectionId, "pay-refund")).toBe("unchanged");
  expect(await bookings.markDue(connectionId, "bkUnknown")).toBe("unchanged");
  expect(await payments.markDue(connectionId, "pay-unknown")).toBe("unchanged");

  expect(await bookings.get(connectionId, "bkEnded")).toMatchObject({ markSeq: 0 });
  expect((await payments.get(connectionId, "pay-refund"))?.duePK).toBeUndefined();
  expect(await bookings.get(connectionId, "bkUnknown")).toBeUndefined();
  expect(await payments.get(connectionId, "pay-unknown")).toBeUndefined();
  expect((await connections.get(connectionId))?.keySeq).toBe(keySeq);
});

// Two deliveries of one webhook: the second must not put the booker's payment back to the start.
it("does not create a booking twice", async () => {
  const { connectionId } = await seedSignIn();
  await bookings.create(connectionId, "bkTwice", bookingFields);
  await patchRow(connectionId, "BK#bkTwice", { state: "paid", paymentId: "pay-1" });

  expect(await bookings.create(connectionId, "bkTwice", bookingFields)).toBe("unchanged");

  expect(await bookings.get(connectionId, "bkTwice")).toMatchObject({ state: "paid", paymentId: "pay-1" });
});

// A worker that stalled writes its later time over the one that decides about the refund.
it("keeps the first cancel time that was read", async () => {
  const { connectionId } = await seedSignIn();
  await bookings.create(connectionId, "bkCancel", bookingFields);

  await bookings.saveCancelTime({ connectionId, uid: "bkCancel" }, 1_801_472_400_000);
  await bookings.saveCancelTime({ connectionId, uid: "bkCancel" }, 1_801_476_000_000);

  expect(await bookings.get(connectionId, "bkCancel")).toMatchObject({ cancelledAt: 1_801_472_400_000 });
});

// Cal.com sends a webhook up to 4 times: a later time could fall after the refund cutoff.
it("keeps the time of the first cancel webhook", async () => {
  const { connectionId } = await seedSignIn();
  await bookings.create(connectionId, "bkCancel", bookingFields);

  await bookings.markDue(connectionId, "bkCancel", { webhookAt: 1_800_000_000_000 });
  await bookings.markDue(connectionId, "bkCancel", { webhookAt: 1_800_000_040_000 });
  await bookings.markDue(connectionId, "bkCancel");

  expect(await bookings.get(connectionId, "bkCancel")).toMatchObject({ webhookAt: 1_800_000_000_000, markSeq: 3 });
});

// The purge deletes the partition next: a mark that looks stored would lose a refund in silence.
it("throws on a mark while the connection is being purged, and stores nothing", async () => {
  const { connectionId } = await seedSignIn();
  await seedPayment(ctx, connectionId, "pay-purge");
  await patchConnection(connectionId, { purgingAt: 1_796_860_800_000 });
  const before = await connections.get(connectionId);

  await expect(payments.markDue(connectionId, "pay-purge")).rejects.toThrow("The connection is gone, disconnected or being purged");

  expect(await payments.get(connectionId, "pay-purge")).toMatchObject({ markSeq: 0 });
  expect(await connections.get(connectionId)).toEqual(before);
});

// A late webhook after the purge must not write back a connection that has no owner and no key.
it("throws on a new booking for a connection that is gone, and writes nothing", async () => {
  const connectionId = "00000000-0000-4000-8000-000000000000";

  await expect(bookings.create(connectionId, "bkGone", bookingFields)).rejects.toThrow(
    "The connection is gone, disconnected or being purged",
  );

  expect(await connections.get(connectionId)).toBeUndefined();
  expect(await bookings.get(connectionId, "bkGone")).toBeUndefined();
});
