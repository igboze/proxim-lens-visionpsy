import { bindings, defineConfig, defineContainer, exports } from "cf/config";
import * as entrypoint from "./worker/index.ts" with { type: "cf-worker" };

const lensContainer = defineContainer({
  name: "proxim-lens-visionpsy",
  schedulingPolicy: "durable-object",
  images: {
    base: {
      dockerfile: "./Dockerfile",
    },
  },
});

export default defineConfig({
  worker: {
    name: "proxim-lens-visionpsy",
    entrypoint,
    compatibilityDate: "2026-12-31",
    workersDev: true,
    observability: {
      enabled: true,
      traces: {
        enabled: true,
      },
    },
    env: {
      PROXIM_LENS_CONTAINER: bindings.durableObject({
        worker: "proxim-lens-visionpsy",
        exportName: "ProximLensContainer",
      }),
    },
    exports: {
      ProximLensContainer: exports.durableObject({
        storage: "sqlite",
        container: lensContainer,
      }),
    },
  },
  containers: [lensContainer],
});
