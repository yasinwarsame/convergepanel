/**
 * NX16 (Next.js 16): the real client build gives browser code a `process` global through webpack's ProvidePlugin
 * (`next/dist/build/webpack-config.js`: `process: [require.resolve('process')]`, aliased to
 * `next/dist/build/polyfills/process`). esbuild has no ProvidePlugin, so the telemetry harness injects that SAME module
 * (and defines `global` / `__dirname` the way webpack 5's web-target defaults do — see the harness). Next 16's
 * `next/dist/shared/lib/constants.js` (reached through `@sentry/nextjs`) reads `process?.features` at module load and
 * throws `ReferenceError: process is not defined` without it.
 */
const nextProcessPolyfill = require("next/dist/build/polyfills/process");
export { nextProcessPolyfill as process };
