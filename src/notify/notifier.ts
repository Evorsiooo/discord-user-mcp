import { DurableObject } from "cloudflare:workers";
import { DiscordClient } from "../discord";
import { NotifierCore, type BoostInput, type SqlLike, type WatchInput } from "./core";
import { routineFire, type RoutineEnv } from "./routine";

interface NotifierEnv extends RoutineEnv {
  DISCORD_USER_TOKEN: string;
}

/** One instance ("main") keeps the watch list in its own SQLite and runs every cron tick. */
export class Notifier extends DurableObject<NotifierEnv> {
  private readonly core: NotifierCore;

  constructor(ctx: DurableObjectState, env: NotifierEnv) {
    super(ctx, env);
    this.core = new NotifierCore(ctx.storage.sql as unknown as SqlLike, {
      discord: new DiscordClient({ token: env.DISCORD_USER_TOKEN }),
      fire: routineFire(env),
    });
  }

  tick() {
    return this.core.tick();
  }
  status() {
    return this.core.status();
  }
  addWatch(input: WatchInput) {
    return this.core.addWatch(input);
  }
  boost(input: BoostInput) {
    return this.core.boost(input);
  }
  clearBoost(id: number) {
    return this.core.clearBoost(id);
  }
  removeWatch(id: number) {
    return this.core.removeWatch(id);
  }
  snooze(minutes: number, id?: number) {
    return this.core.snooze(minutes, id);
  }
  configure(options: { default_check_minutes?: number; daily_cap?: number; resume?: boolean }) {
    return this.core.configure(options);
  }
  testFire() {
    return this.core.testFire();
  }
}
