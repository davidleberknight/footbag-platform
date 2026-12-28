import { defineConfig } from '@playwright/test';
import base from './playwright.config';

/**
 * Playwright config for the rendered-style check (`e2e/rendered-style.spec.ts`):
 * every page view measured against the layout standard on the same local
 * throwaway stack the browser suite boots. It is its own config and its own CI
 * job because it walks the whole site and renders every view twice, which
 * would double the browser suite's run time if folded into it.
 *
 * A run of named views keeps the browser suite's trace of a failure. A
 * whole-site run records none: Playwright records every page before it knows
 * whether to keep the trace, gigabytes over the whole site, and the findings
 * file already names each failure.
 */
export default defineConfig({
  ...base,
  use: { ...base.use, trace: process.env.RENDERED_STYLE_VIEWS ? base.use?.trace : 'off' },
  testIgnore: [],
  testMatch: ['rendered-style.spec.ts'],
});
