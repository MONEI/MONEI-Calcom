import { afterEach, expect, it, vi } from "vitest";
import { api } from "../../ui/api.ts";

afterEach(() => vi.unstubAllGlobals());

function answerWith(...answers: (Response | Error)[]) {
  const fetchMock = vi.fn<typeof fetch>();
  for (const answer of answers) {
    if (answer instanceof Error) fetchMock.mockRejectedValueOnce(answer);
    else fetchMock.mockResolvedValueOnce(answer);
  }
  vi.stubGlobal("fetch", fetchMock);
}

const lost = new TypeError("Failed to fetch");

// The merchant is told that a finished disconnect failed, or that a failed one is finished.
it("reads a disconnect whose answer got lost as done only when the session is over", async () => {
  answerWith(lost, Response.json({ error: "Sign in again." }, { status: 401 }));
  await expect(api.disconnect()).resolves.toBeUndefined();

  answerWith(lost, Response.json({ connectionId: "c1" }));
  await expect(api.disconnect()).rejects.toThrow("We could not reach the server.");
});

it("does not call a disconnect done when the session had ended before it", async () => {
  answerWith(Response.json({ error: "Sign in again." }, { status: 401 }));
  await expect(api.disconnect()).rejects.toMatchObject({ status: 401 });
});
