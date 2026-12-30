import type { NextConfig } from "next";

const IS_DEV = process.env.NODE_ENV === "development";

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${IS_DEV ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' https:",
  "font-src 'self' data:",
  "worker-src 'self' blob:",
  "connect-src 'self' https://rpc.bloodclient.app wss://rpc.bloodclient.app https://studio.bloodclient.app https://*.bloodclient.app https://*.helius-rpc.com https://api.mainnet-beta.solana.com https://lite-api.jup.ag https://quote-api.jup.ag https://api.jup.ag https://api.geckoterminal.com https://images.pump.fun wss:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "object-src 'none'",
  "form-action 'self'",
].join("; ");

const SECURITY_HEADERS = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
  { key: "Content-Security-Policy", value: CONTENT_SECURITY_POLICY },
];

const nextConfig: NextConfig = {
  devIndicators: false,
  turbopack: {
    root: import.meta.dirname,
    rules: { "*.css": { loaders: ["@tailwindcss/turbopack"], as: "*.css" } },
  },
  redirects: async () => [{ source: "/block", destination: "/verify", permanent: true }],
  headers: async () => [
    {
      source: "/(.*)",
      headers: SECURITY_HEADERS,
    },
  ],
};

export default nextConfig;
