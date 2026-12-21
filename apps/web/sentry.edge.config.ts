// This file configures the initialization of Sentry for edge features (middleware, edge routes, and so on).
// The config you add here will be used whenever one of the edge features is loaded.
// Note that this config is unrelated to the Vercel Edge Runtime and is also required when running locally.
// https://docs.sentry.io/platforms/javascript/guides/nextjs/

import { env } from "@/env.mjs"
import * as Sentry from "@sentry/nextjs"

Sentry.init({
  dsn: env.NEXT_PUBLIC_SENTRY_DSN,

  // Explicitly disable PII, cookies, query params, HTTP request/response bodies,
  // and MCP/GenAI payload capture so edge diagnostics match our Privacy Policy (#4575).
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: false,
    httpBodies: [],
    urlQueryParams: false,
    mcp: { inputs: false, outputs: false },
    genAI: { inputs: false, outputs: false },
  },

  // Define how likely traces are sampled. Adjust this value in production, or use tracesSampler for greater control.
  tracesSampleRate: 0.3,

  // Setting this option to true will print useful information to the console while you're setting up Sentry.
  debug: false,
})
