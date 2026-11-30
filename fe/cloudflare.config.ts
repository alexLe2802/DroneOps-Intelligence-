import { bindings, defineConfig, defineWorker } from "cf/config";

const isolatedCi = process.env.DRONEOPS_CI === "true";

export default defineConfig({
  accountId: "3b1490e057f7adcb19e8a45449766e69",
  worker: defineWorker({
    name: "droneops-web",
    entrypoint: "vinext/server/fetch-handler",
    compatibilityDate: "2026-11-04",
    compatibilityFlags: ["nodejs_compat"],
    domains: isolatedCi ? [] : ["droneops.click", "www.droneops.click"],
    observability: {
      enabled: true,
      logs: { enabled: true, headSamplingRate: 0.1 },
      traces: { enabled: true, headSamplingRate: 0.01 },
    },
    assets: {
      htmlHandling: "none",
      notFoundHandling: "none",
      runWorkerFirst: ["/*", "!/_next/static/*", "!/*/_next/static/*"],
    },
    env: {
      ...Object.fromEntries(
        (isolatedCi ? [] : ["API_KEY", "AUTH_DOMAIN", "PROJECT_ID", "APP_ID", "STORAGE_BUCKET", "MESSAGING_SENDER_ID"])
          .map((suffix) => `NEXT_PUBLIC_FIREBASE_${suffix}`)
          .filter((name) => process.env[name])
          .map((name) => [name, bindings.text(process.env[name]!)]),
      ),
      ASSETS: bindings.assets(),
      API_BASE_URL: bindings.text(isolatedCi ? "http://127.0.0.1:18080" : "https://api.droneops.click"),
    },
  }),
});
