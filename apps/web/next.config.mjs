import withPlaiceholder from "@plaiceholder/next"
// @sentry/nextjs 11 exposes the build wrapper from the "/config" subpath only
import { withSentryConfig } from "@sentry/nextjs/config"
import plugin from "next-intl/plugin"
import path from "path"
import { fileURLToPath } from "url"

import { env } from "./src/env.mjs"

const withNextIntl = plugin("./src/i18n/request.ts")

// ESM-safe __dirname
const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: env.NEXT_OUTPUT || undefined,
  // Both come from the prebuilt deploy workflow (scripts/vercel_prebuilt.py,
  // DOS/Rate#4141). The commit is inlined for /api/health, because Vercel has
  // no Git metadata for a CLI deployment.
  ...(process.env.NEXT_DEPLOYMENT_ID
    ? { deploymentId: process.env.NEXT_DEPLOYMENT_ID }
    : {}),
  ...(process.env.RATE_BUILD_COMMIT_SHA
    ? { env: { RATE_BUILD_COMMIT_SHA: process.env.RATE_BUILD_COMMIT_SHA } }
    : {}),
  reactStrictMode: true,
  // No X-Powered-By: it only advertises the framework.
  poweredByHeader: false,
  // React Compiler (stable in Next.js 16) memoizes components and hooks at build time.
  reactCompiler: true,
  experimental: {
    externalDir: true,
    // Next.js 16 defaults to Turbopack, where cssChunking: "strict" throws
    // (webpack-only). Loose chunking (true) merged unrelated route CSS modules
    // into the global layout next/font chunk shipped on every route, while
    // requestCost: 0 split the 7 tiny 200-500 B @font-face chunks and
    // NavigationProgress.module.css into separate HTTP/2 CSS responses on every
    // page. Calibrating graph chunking to requestCost: 2500 (~8x below
    // Turbopack's 20000 default) with weightDistribution: 1 coalesces tiny
    // shared/same-route chunks while keeping unrelated route CSS modules
    // isolated; webpack keeps "strict" (DOS/Rate#3869, #3893, #3909).
    cssChunking: process.env.TURBOPACK
      ? { type: "graph", requestCost: 2500, weightDistribution: 1 }
      : "strict",
    // Rewrite barrel imports to direct module imports at build time so client
    // and server bundles only trace referenced exports (DOS/Rate#4505).
    optimizePackageImports: [
      "@repo/shared-data",
      "@repo/shared-data/rules",
      "@radix-ui/react-slot",
    ],
  },
  transpilePackages: ["@repo/design-system"],
  turbopack: {
    resolveAlias: {
      "next-intl/config": "./src/i18n/request.ts",
    },
  },
  typescript: {
    ignoreBuildErrors: false,
  },
  // Allow alternate dev origins (localhost, 127.0.0.1, LAN IP, MCP)
  allowedDevOrigins: [
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "http://192.168.50.99:3000",
    "http://host.docker.internal:3000",
  ],
  images: {
    // Be aware that Strapi has optimization on by default
    // Do not optimize all images by default.
    // This is because the optimization process can be slow and resource-intensive. Instead, only optimize images that are requested by the browser.
    unoptimized: true,

    // AVIF generally takes 20% longer to encode but it compresses 20% smaller compared to WebP.
    // This means that the first time an image is requested, it will typically be slower and then subsequent requests that are cached will be faster.
    formats: ["image/webp" /* 'image/avif' */],

    // The optimized image file will be served for subsequent requests until the expiration is reached.
    // When a request is made that matches a cached but expired file, the expired image is served stale immediately.
    // Then the image is optimized again in the background (also called revalidation) and saved to the cache with the new expiration date.
    minimumCacheTTL: 60 * 15, // 15 minutes - after this time, the image will be revalidated

    // You can configure deviceSizes or imageSizes to reduce the total number of possible generated images.
    // Please check: https://nextjs.org/docs/14/app/api-reference/components/image#imagesizes
    deviceSizes: [420, 768, 1024],

    remotePatterns: [
      {
        protocol: "https",
        hostname: "cdn.rate.vn",
      },
      {
        protocol: "https",
        hostname: "*",
      },
      {
        protocol: "http",
        hostname: "127.0.0.1",
      },
    ],
  },

  webpack: (config, { dev }) => {
    if (config.cache && !dev) {
      // Switching between memory and filesystem cache
      // Memory cache is faster and can be beneficial in environments with slow or limited disk access,
      // but it isn't persistent across builds and requires higher memory usage.
      // Filesystem cache survives across builds but may cause large `.next/cache` folder.
      config.cache = Object.freeze({
        type: env.WEBPACK_CACHE_TYPE || "filesystem",
      })
    }
    config.resolve = config.resolve || {}
    config.resolve.alias = {
      ...(config.resolve.alias || {}),
      "next-intl/config": path.resolve(__dirname, "src/i18n/request.ts"),
    }
    return config
  },

  async headers() {
    return [
      // API JSON is linked from /developers but is not a search result
      // (DOS/Rate#746).
      {
        source: "/api/:path*",
        headers: [{ key: "X-Robots-Tag", value: "noindex" }],
      },
      // Unhashed static assets (logo, device photos, OG image, icons, and web
      // manifest) were served with max-age=0, a revalidation round trip per
      // asset on every page view. A day fresh, then a week reused while
      // revalidating; not immutable because the file names do not change with
      // the content (DOS/Rate#1062, DOS/Rate#3342).
      ...[
        "/img/:path*",
        "/images/:path*",
        "/favicon.ico",
        "/icon.png",
        "/apple-icon.png",
        "/manifest.webmanifest",
      ].map((source) => ({
        source,
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=86400, stale-while-revalidate=604800",
          },
        ],
      })),
      // Device photo renditions carry a hash of their source in the file name
      // (scripts/device-images.mjs), so they never change in place. Listed
      // after /img/:path* so this Cache-Control wins (DOS/Rate#1332).
      {
        source: "/img/devices/sized/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=31536000, immutable",
          },
        ],
      },
      {
        source: "/(.*)",
        headers: [
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          {
            key: "X-Frame-Options",
            value: "SAMEORIGIN",
          },
          {
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=()",
          },
          {
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains; preload",
          },
        ],
      },
      // Every path the proxy does not serve (its matcher in src/proxy.ts):
      // pages get it in a <meta> tag (PAGE_META_CSP). Vercel copies config
      // headers onto the request, and an enforcing policy there hides the
      // report-only one Next.js reads the nonce from (DOS/Rate#1345). Dotted
      // dynamic page slugs stay with the proxy (DOS/Rate#1807).
      {
        source:
          "/:path((?:_next|_vercel|api|monitoring|sitemap|(?!(?:(?:cs|en|vi)/)?(?:merchants|compare|smartphones|laptops|tablets|smartwatches|earbuds|tvs|air-conditioners|refrigerators|washing-machines|air-purifiers|bank-savings|internet-telecom|supplements|cosmetics|mother-baby|restaurants|cafes|hotels|homestays|dental-clinics|gyms-fitness|spas-aesthetics|english-centers|credit-cards|monitors|cameras|vps-hosting|real-estate-projects|real-estate-developers|real-estate-contractors|property-management|chains|banks|bank-branches|hosting-providers|telecom-providers|hospitals-clinics|schools)/[a-zA-Z0-9][a-zA-Z0-9_-]*(?:[.][a-zA-Z0-9_-]+)*/?$)[^.]*\\.).*)",
        headers: [
          {
            key: "Content-Security-Policy",
            value:
              "frame-ancestors 'self'; base-uri 'self'; form-action 'self'; object-src 'none';",
          },
        ],
      },
      // Preserve Vary: Accept on public HTML routes alongside Next.js App Router
      // RSC Vary tokens (RFC 9110 section 12.5.5) so CDN/shared caches do not
      // collapse text/markdown and text/html representations while leaving
      // static assets, APIs, and RSC payloads untouched (DOS/Rate#4623).
      {
        source: "/",
        missing: [{ type: "host", value: "api\\.rate\\.vn" }],
        headers: [{ key: "Vary", value: "Accept" }],
      },
      {
        source:
          "/:path((?!_next|_vercel|api|img/|images/|monitoring|sitemap|(?:[^/]*/)*[^/]*[.]rsc/?$|(?!(?:(?:cs|en|vi)/)?(?:merchants|compare|smartphones|laptops|tablets|smartwatches|earbuds|tvs|air-conditioners|refrigerators|washing-machines|air-purifiers|bank-savings|internet-telecom|supplements|cosmetics|mother-baby|restaurants|cafes|hotels|homestays|dental-clinics|gyms-fitness|spas-aesthetics|english-centers|credit-cards|monitors|cameras|vps-hosting|real-estate-projects|real-estate-developers|real-estate-contractors|property-management|chains|banks|bank-branches|hosting-providers|telecom-providers|hospitals-clinics|schools)/[a-zA-Z0-9][a-zA-Z0-9_-]*(?:[.][a-zA-Z0-9_-]+)*/?$)[^.]*\\..*).*)",
        missing: [{ type: "host", value: "api\\.rate\\.vn" }],
        headers: [{ key: "Vary", value: "Accept" }],
      },
    ]
  },

  // www.rate.vn is assigned to the project too; one host keeps links,
  // cookies and analytics together. Path and query are kept (DOS/Rate#744).
  async redirects() {
    return [
      {
        source: "/:path*",
        has: [{ type: "host", value: "www.rate.vn" }],
        destination: "https://rate.vn/:path*",
        permanent: true,
      },
      {
        source: "/terms-of-service",
        destination: "/terms",
        permanent: true,
      },
      {
        source: "/terms-of-services",
        destination: "/terms",
        permanent: true,
      },
    ]
  },

  // iOS asks for these paths on its own; the 180px icon from
  // app/apple-icon.png is served at /apple-icon.png (DOS/Rate#732).
  async rewrites() {
    return [
      { source: "/apple-touch-icon.png", destination: "/apple-icon.png" },
      {
        source: "/apple-touch-icon-precomposed.png",
        destination: "/apple-icon.png",
      },
      // A missing dotted path ("/foo.png", "/ads.txt") skips the proxy, so it
      // would land on [locale] with the file name as the locale, and the
      // layout's notFound() gets Next's empty error shell (DOS/Rate#1463).
      // Sent to a path no route matches, it gets app/not-found.tsx rendered
      // on the server with status 404 instead. These rewrites run after
      // public files and static routes (robots.txt, icon.png, sitemap.xml),
      // so those still load; Next and Vercel assets, the API and dotted
      // dynamic page slugs (/merchants/:id, /compare/:versus, /:category/:slug,
      // DOS/Rate#1807) are left alone. Only a dot in the last segment counts:
      // "/a.b/smartphones" still lands on [locale] and gets the shell (status 404).
      // The RSC payload of a page is a dotted path too: on Vercel a client
      // navigation or prefetch of /smartphones asks for /vi/smartphones.rsc
      // (and /vi.rsc, /vi/cafes.segments/_tree.segment.rsc ...). Those were
      // rewritten to the 404 as well, so every in-app link to a category, the
      // home page or the leaderboard fell back to a full page load
      // (DOS/Rate#2234). Anything ending in .rsc is left alone; only
      // /:category/:slug.rsc used to escape through the dotted slug rule.
      {
        source:
          "/:path((?!_next/|_vercel/|api/|(?:[^/]*/)*[^/]*[.]rsc/?$|(?:(?:cs|en|vi)/)?(?:merchants|compare|smartphones|laptops|tablets|smartwatches|earbuds|tvs|air-conditioners|refrigerators|washing-machines|air-purifiers|bank-savings|internet-telecom|supplements|cosmetics|mother-baby|restaurants|cafes|hotels|homestays|dental-clinics|gyms-fitness|spas-aesthetics|english-centers|credit-cards|monitors|cameras|vps-hosting|real-estate-projects|real-estate-developers|real-estate-contractors|property-management|chains|banks|bank-branches|hosting-providers|telecom-providers|hospitals-clinics|schools)/[a-zA-Z0-9][a-zA-Z0-9_-]*(?:[.][a-zA-Z0-9_-]+)*/?$)(?:[^/]*/)*[^/.]*[.][^/]*)",
        destination: "/vi/__not-found",
      },
    ]
  },
}

const withConfig = (() => {
  let config = withNextIntl(withPlaiceholder(nextConfig))

  // Only enable Sentry webpack wrapping when DSN is provided (e.g., in CI/production)
  if (!env.NEXT_PUBLIC_SENTRY_DSN) {
    return config
  }

  config = withSentryConfig(config, {
    // For all available options, see:
    // https://github.com/getsentry/sentry-webpack-plugin#options

    // Pass org, project and auth token to be able to upload source maps
    org: env.SENTRY_ORG,
    project: env.SENTRY_PROJECT,
    authToken: env.SENTRY_AUTH_TOKEN,

    // Without a token nothing can be uploaded, so do not generate maps.
    sourcemaps: { disable: !env.SENTRY_AUTH_TOKEN },

    // Only print logs for uploading source maps in CI
    silent: !process.env.CI,

    // For all available options, see:
    // https://docs.sentry.io/platforms/javascript/guides/nextjs/manual-setup/

    // Upload a larger set of source maps for prettier stack traces (increases build time)
    widenClientFileUpload: true,

    // Automatically annotate React components to show their full name in breadcrumbs and session replay
    reactComponentAnnotation: {
      enabled: true,
    },

    // Uncomment to route browser requests to Sentry through a Next.js rewrite to circumvent ad-blockers.
    // This can increase your server load as well as your hosting bill.
    // Note: Check that the configured route will not match with your Next.js middleware, otherwise reporting of client-
    // side errors will fail.
    // tunnelRoute: "/monitoring",

    // Generated source maps are deleted after upload by default
    // (sourcemaps.deleteSourcemapsAfterUpload), which replaces the removed hideSourceMaps option.

    // Tree-shake Sentry SDK logger statements (replaces the removed disableLogger option; webpack builds only)
    webpack: {
      treeshake: {
        removeDebugLogging: true,
      },
    },
  })
  return config
})()

export default withConfig
