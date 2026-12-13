import { releaseResponse, maintainRelease } from "./release-freshness.ts";
import { enqueueOperationalAlert } from "./operational-alerts.ts";
import handler, { Workspace } from "./canary-edge.ts";
import { presentBrowserResponse } from "./browser-presentation.ts";
import type { Env } from "./types.ts";

export { Workspace };

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const release = await releaseResponse(request, env);
    if (release) return release;
    const response = await handler.fetch(request, env, ctx);
    return presentBrowserResponse(request, response, env);
  },
  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ) {
    if (
      controller.cron === "17 * * * *" &&
      ["production", "staging"].includes(env.DEPLOY_ENV || "")
    ) {
      ctx.waitUntil(
        maintainRelease(env)
          .then((result) => {
            if (result !== "current")
              console.log(
                JSON.stringify({
                  event: "release_freshness",
                  result,
                  release: env.RELEASE_SHA,
                }),
              );
          })
          .catch(async () => {
            console.error(
              JSON.stringify({
                event: "release_freshness_failed",
                release: env.RELEASE_SHA,
              }),
            );
            await enqueueOperationalAlert(env, {
              class: "recovery_state",
              severity: "critical",
              code: "RELEASE_FRESHNESS_FAILED",
              dedupe: "manifest:" + env.RELEASE_SHA,
              windowMs: 86400000,
            });
            throw Error("Release freshness could not be confirmed");
          }),
      );
    }
    return handler.scheduled(controller, env, ctx);
  },
} satisfies ExportedHandler<Env>;
