import { DurableObject } from "cloudflare:workers";

interface Env {
  PROXIM_LENS_CONTAINER: DurableObjectNamespace<ProximLensContainer>;
}

const PORT = 3090;
// Automatically sleep after 10 minutes of inactivity ($0 idle compute); wakes on next judge visit
const INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000;

export class ProximLensContainer extends DurableObject<Env> {
  private starting: Promise<void> | undefined;
  private monitoring: Promise<void> | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const container = ctx.container;
    if (container?.running) {
      void ctx.blockConcurrencyWhile(() =>
        container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS),
      );
      this.observeExit();
    }
  }

  async fetch(request: Request): Promise<Response> {
    this.starting ??= this.startAndWaitForPort().finally(() => {
      this.starting = undefined;
    });
    await this.starting;

    const url = new URL(request.url);
    url.protocol = "http:";
    url.host = "container";
    const forwarded = new Request(url, request);
    forwarded.headers.delete("host");
    return this.ctx.container!.getTcpPort(PORT).fetch(forwarded);
  }

  private async startAndWaitForPort(): Promise<void> {
    const container = this.ctx.container!;
    if (!container.running) {
      container.start({
        image: container.images.base,
        instance: "standard-4", // 4 vCPU, 12 GiB RAM, 20 GB disk for QVAC VisionPsy2-850M
        enableInternet: true,   // Required for live Proxim APIs (https://proximfi.xyz)
        env: {
          PORT: String(PORT),
          HOST: "0.0.0.0",
          LLAMA_THREADS: "4",
          PROXIM_APP_API_BASE: "https://proximfi.xyz/api/app/v1",
          PROXIM_API_BASE: "https://proximfi.xyz/api/v1",
          PROXIM_LENS_CLOUDFLARE_CONTAINER: "true",
        },
      });
    }
    this.observeExit();
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);

    const port = container.getTcpPort(PORT);
    for (let attempt = 0; attempt < 150; attempt++) {
      try {
        const response = await port.fetch("http://container/health", {
          signal: AbortSignal.timeout(1000),
        });
        await response.body?.cancel();
        if (response.ok) return;
      } catch {
        // Container HTTP server is still starting
      }
      await scheduler.wait(250);
    }
    throw new Error("Proxim Lens container did not become ready on port 3090");
  }

  private observeExit(): void {
    if (this.monitoring) return;
    this.monitoring = this.ctx
      .container!.monitor()
      .then(() => console.log("[ProximLensContainer] exited cleanly"))
      .catch((error: unknown) => console.error("[ProximLensContainer] exited with error:", error))
      .finally(() => {
        this.monitoring = undefined;
      });
    this.ctx.waitUntil(this.monitoring);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // Singleton container keeps VisionPsy2-850M warm across sessions & preserves chat/OTP state
    const id = env.PROXIM_LENS_CONTAINER.idFromName("proxim-lens-primary");
    const stub = env.PROXIM_LENS_CONTAINER.get(id);
    return stub.fetch(request);
  },
};
