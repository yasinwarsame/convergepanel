/**
 * NX16 (React 19) test helper — NOT a spec (no .spec suffix).
 *
 * React 19's react-test-renderer is concurrent-only outside React Native (`isConcurrentOnly`
 * in react-test-renderer.development.js `create`): `TestRenderer.create()` called outside `act()`
 * only SCHEDULES the render, so `toJSON()` is null and `.root` throws "Can't access .root on
 * unmounted test renderer". React 18's legacy `create()` committed synchronously. `createCommitted`
 * restores exactly that: it performs the same `create()` inside a synchronous `act()`, so the tree
 * is committed before the caller's assertions run. It changes no assertion.
 */
import TestRenderer, { act } from "react-test-renderer";
import type { ReactElement } from "react";

// React's documented flag for test environments that use act() (otherwise React logs
// "The current testing environment is not configured to support act(...)").
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export function createCommitted(element: ReactElement, options?: TestRenderer.TestRendererOptions): TestRenderer.ReactTestRenderer {
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  act(() => {
    renderer = TestRenderer.create(element, options);
  });
  if (!renderer) throw new Error("createCommitted: renderer was not created");
  return renderer;
}

/**
 * The exact deprecation notice React 19's react-test-renderer logs (console.error) on EVERY `create()` outside
 * React Native. It is framework noise, not an application error.
 */
export const REACT_TEST_RENDERER_DEPRECATION = "react-test-renderer is deprecated. See https://react.dev/warnings/react-test-renderer";

/**
 * For specs that assert "no console.error": every console.error call EXCEPT exactly the renderer's own deprecation
 * notice (first argument equal to the full string, nothing else). Any other call — including any other React warning —
 * is returned, so `expect(consoleErrorsExceptRendererDeprecation()).toEqual([])` keeps the original assertion.
 */
export function consoleErrorsExceptRendererDeprecation(): unknown[][] {
  const mock = (console.error as unknown as jest.Mock).mock;
  if (!mock) throw new Error("console.error is not a jest mock/spy in this spec");
  return mock.calls.filter((args: unknown[]) => !(args.length === 1 && args[0] === REACT_TEST_RENDERER_DEPRECATION));
}
