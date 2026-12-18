import { createMcpHandler } from "agents/mcp/server";
import { isAuthorized } from "./auth";
import { DiscordClient } from "./discord";
import type { Notifier } from "./notify/notifier";
import { createServer } from "./tools";

export { Notifier } from "./notify/notifier";

export interface Env {
  DISCORD_USER_TOKEN: string;
  SERVER_SECRET: string;
  NOTIFIER: DurableObjectNamespace<Notifier>;
  /** Routine API trigger URL and token, set as secrets. Notifications stay off until both exist. */
  ROUTINE_FIRE_URL?: string;
  ROUTINE_TOKEN?: string;
}

const ROUTE = "/mcp";

const notifierStub = (env: Env) => env.NOTIFIER.get(env.NOTIFIER.idFromName("main"));

export default {
  async fetch(request, env, ctx): Promise<Response> {
    if (new URL(request.url).pathname !== ROUTE) return new Response(null, { status: 404 });
    if (!(await isAuthorized(request, env.SERVER_SECRET))) return new Response(null, { status: 401 });
    if (!env.DISCORD_USER_TOKEN) return new Response("DISCORD_USER_TOKEN is not set.", { status: 500 });

    const discord = new DiscordClient({ token: env.DISCORD_USER_TOKEN });
    // corsOptions: false sends no Access-Control-* headers: only Claude's cloud calls this, never a browser.
    const handler = createMcpHandler(() => (() => {
      const stub = notifierStub(env);
      return createServer(discord, stub, stub);
    })(), { route: ROUTE, corsOptions: false });
    return handler(request, env, ctx);
  },

  // Cron trigger (every minute): the watcher decides what, if anything, is due.
  async scheduled(_controller, env, ctx): Promise<void> {
    if (!env.DISCORD_USER_TOKEN) return;
    ctx.waitUntil(notifierStub(env).tick());
  },
} satisfies ExportedHandler<Env>;
