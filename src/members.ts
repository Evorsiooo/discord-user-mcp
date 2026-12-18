// Server nicknames: a person's name inside one server can differ from their account names
// (for example a verification bot renames members). Best effort, cached for a few minutes.

import type { DiscordClient, Message } from "./discord";

const TTL_MS = 10 * 60_000;
const MAX_LOOKUPS_PER_CALL = 8;
const cache = new Map<string, { nick: string | null; expires: number }>();

/** Clears the cache (tests). */
export function resetNickCache(): void {
  cache.clear();
}

/** Map of user id to server nickname for the authors of these messages; empty outside servers or when Discord will not say. */
export async function serverNicks(discord: DiscordClient, channelId: string, messages: Message[], now: () => number = Date.now): Promise<Map<string, string>> {
  const nicks = new Map<string, string>();
  const missing = [...new Set(messages.filter((m) => !m.webhook_id && !m.member?.nick).map((m) => m.author.id))];
  if (missing.length === 0) return nicks;
  let guildId: string | undefined;
  try {
    guildId = (await discord.getChannel(channelId)).guild_id;
  } catch {
    return nicks;
  }
  if (!guildId) return nicks;

  let lookups = 0;
  await Promise.all(
    missing.map(async (userId) => {
      const key = `${guildId}:${userId}`;
      const hit = cache.get(key);
      if (hit && hit.expires > now()) {
        if (hit.nick) nicks.set(userId, hit.nick);
        return;
      }
      if (lookups >= MAX_LOOKUPS_PER_CALL) return;
      lookups++;
      let nick: string | null = null;
      try {
        nick = (await discord.getMember(guildId!, userId))?.nick ?? null;
      } catch {
        nick = null;
      }
      cache.set(key, { nick, expires: now() + TTL_MS });
      if (nick) nicks.set(userId, nick);
    }),
  );
  return nicks;
}
