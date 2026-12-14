/**
 * Regression: when the payload's governance status changes for the SAME record, the result view
 * returns to the cached wording AND re-reads the server governance, so it never stays stuck on "cached" after a
 * successful read, and never shows the new payload status as a current approval before the server answers.
 */
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, className }: Record<string, unknown>) => require("react").createElement("a", { href, className }, children as never),
}));
const mockAuth = { user: { uid: "uid-owner", email: "owner@example.com" }, authReady: true }; // stable user object, as AuthProvider keeps the Firebase user in state
jest.mock("@/components/AuthProvider", () => ({ useAuth: () => mockAuth }));
const mockedAuthedFetch = jest.fn();
jest.mock("@/lib/client/authedFetch", () => ({ authedFetch: (...a: unknown[]) => mockedAuthedFetch(...a) }));
jest.mock("@/hooks/useUserPlan", () => ({ useUserPlan: () => ({ plan: "pro", governanceAssignedReviewerEmail: null }) }));

import { createElement } from "react";
import TestRenderer, { act } from "react-test-renderer";
import ClaimVerificationResult from "@/components/ClaimVerificationResult";
import VideoVerificationResult from "@/components/VideoVerificationResult";
import { GovernanceBadge } from "@/components/GovernanceBadge";
import { claimFixture, videoFixture } from "@/components/verification/__tests__/verificationResultFixtures";

async function flush() {
  for (let i = 0; i < 4; i += 1) await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
}
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
const ok = (status: string) => ({ ok: true, json: async () => ({ ok: true, governanceStatus: status }) });

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

it.each([
  ["claim", ClaimVerificationResult, (o: Record<string, unknown>) => claimFixture(o as never)],
  ["video", VideoVerificationResult, (o: Record<string, unknown>) => videoFixture(o as never)],
] as const)("%s: same record, new payload status -> cached until a second server read answers, then confirmed", async (_n, component, fixture) => {
  mockedAuthedFetch.mockResolvedValueOnce(ok("needs_review"));
  const first = fixture({ governanceStatus: "needs_review" });
  let r!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(createElement(component as never, { data: first, onVerifyAnother: jest.fn() } as never));
  });
  await flush();
  expect(mockedAuthedFetch).toHaveBeenCalledTimes(1);
  expect(r.root.findByType(GovernanceBadge).props.statusCached).toBe(false);

  const second = deferred<ReturnType<typeof ok>>();
  mockedAuthedFetch.mockReturnValueOnce(second.promise);
  await act(async () => {
    r.update(createElement(component as never, { data: { ...first, governanceStatus: "approved" }, onVerifyAnother: jest.fn() } as never));
  });
  await flush();
  expect(mockedAuthedFetch).toHaveBeenCalledTimes(2); // re-read for the same record
  expect(r.root.findByType(GovernanceBadge).props).toMatchObject({ status: "approved", statusCached: true }); // not yet confirmed

  await act(async () => second.resolve(ok("approved")));
  await flush();
  expect(r.root.findByType(GovernanceBadge).props).toMatchObject({ status: "approved", statusCached: false });
});
