/**
 * NX16 (React 19): proof for lib/__tests__/reactTestRendererCommitted.ts.
 *  1. Root cause: React 19's react-test-renderer `create()` outside act() leaves the tree uncommitted (React 18 committed
 *     synchronously). `createCommitted` commits it.
 *  2. The console filter excludes ONLY the renderer's exact deprecation notice; every other console.error survives.
 */
import { createElement } from "react";
import TestRenderer from "react-test-renderer";
import {
  createCommitted,
  consoleErrorsExceptRendererDeprecation,
  REACT_TEST_RENDERER_DEPRECATION,
} from "@/lib/__tests__/reactTestRendererCommitted";

const Hello = ({ name }: { name: string }) => createElement("p", { className: "x" }, `Hello ${name}`);

describe("createCommitted (React 19 concurrent-only test renderer)", () => {
  beforeEach(() => jest.spyOn(console, "error").mockImplementation(() => {}));
  afterEach(() => jest.restoreAllMocks());

  it("ROOT CAUSE: a bare create() outside act() has not committed (toJSON null, .root throws)", () => {
    const bare = TestRenderer.create(createElement(Hello, { name: "a" }));
    expect(bare.toJSON()).toBeNull();
    expect(() => bare.root).toThrow("Can't access .root on unmounted test renderer");
  });

  it("createCommitted commits the same tree synchronously", () => {
    const r = createCommitted(createElement(Hello, { name: "a" }));
    expect(r.toJSON()).toEqual({ type: "p", props: { className: "x" }, children: ["Hello a"] });
    expect(r.root.findByType("p").props.className).toBe("x");
  });

  it("the renderer logs exactly the deprecation notice, which is the only call the filter drops", () => {
    createCommitted(createElement(Hello, { name: "a" }));
    expect((console.error as unknown as jest.Mock).mock.calls).toContainEqual([REACT_TEST_RENDERER_DEPRECATION]);
    expect(consoleErrorsExceptRendererDeprecation()).toEqual([]);
  });

  it("NEGATIVE: any other console.error is kept (other React warnings, app errors, the notice with extra arguments)", () => {
    console.error("Warning: Each child in a list should have a unique \"key\" prop.");
    console.error(new Error("app failure"));
    console.error(REACT_TEST_RENDERER_DEPRECATION, "extra");
    console.error(`${REACT_TEST_RENDERER_DEPRECATION} `);
    expect(consoleErrorsExceptRendererDeprecation()).toHaveLength(4);
  });
});
