import { beforeEach, describe, expect, it } from "vitest";
import { createMcpHandler } from "agents/mcp/server";
import { DiscordClient } from "../src/discord";
import { resetNickCache } from "../src/members";
import { createServer } from "../src/tools";

const CH = "111111111111111111";
const GUILD = "444444444444444444";
const ALICE = "222222222222222222";
const BOB = "333333333333333333";

const msg = (id: string, author: string, username: string) => ({
  id,
  channel_id: CH,
  author: { id: author, username },
  content: "hi",
  timestamp: "2026-10-14T12:00:00.000000+00:00",
});

async function call(name: string, args: Record<string, unknown>, responder: (url: string) => Response) {
  const urls: string[] = [];
  const discord = new DiscordClient({
    token: "t",
    sleep: async () => {},
    fetch: async (url) => {
      urls.push(url);
      return responder(url);
    },
  });
  const handler = createMcpHandler(() => createServer(discord), { corsOptions: false });
  const response = await handler.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: { Host: "localhost", "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  const raw = await response.text();
  const data = raw.split("\n").find((l) => l.startsWith("data: "));
  return { result: JSON.parse(data ? data.slice(6) : raw).result as { content: { text: string }[]; isError?: boolean }, urls };
}

beforeEach(() => resetNickCache());

describe("server nicknames", () => {
  const route = (url: string) => {
    if (url.endsWith(`/channels/${CH}`)) return Response.json({ id: CH, type: 0, guild_id: GUILD });
    if (url.includes(`/channels/${CH}/messages`)) return Response.json([msg("555555555555555551", ALICE, "alice_2231"), msg("555555555555555552", BOB, "bob")]);
    if (url.endsWith(`/guilds/${GUILD}/members/${ALICE}`)) return Response.json({ nick: "Alice (RoVer)", roles: [] });
    if (url.endsWith(`/guilds/${GUILD}/members/${BOB}`)) return Response.json({ nick: null, roles: [] });
    return Response.json({ message: "nope" }, { status: 404 });
  };

  it("read_messages shows the server nickname next to the account names, and looks each person up once", async () => {
    const first = await call("read_messages", { channel_id: CH }, route);
    const lines = first.result.content[0]!.text.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
    expect(lines[0].author).toMatchObject({ username: "alice_2231", server_nick: "Alice (RoVer)" });
    expect(lines[1].author.server_nick).toBeUndefined();
    const second = await call("read_messages", { channel_id: CH }, route);
    expect(second.urls.some((u) => u.includes("/members/"))).toBe(false); // cached
  });

  it("falls back to the profile endpoint, and just omits the nickname when Discord will not say", async () => {
    const viaProfile = await call("read_messages", { channel_id: CH }, (url) => {
      if (url.includes(`/users/${ALICE}/profile`)) return Response.json({ guild_member: { nick: "From profile" } });
      return route(url.includes("/members/") ? "x/nope" : url);
    });
    expect(viaProfile.result.content[0]!.text).toContain("From profile");
    resetNickCache();
    const none = await call("read_messages", { channel_id: CH }, (url) => (url.includes("/members/") || url.includes("/profile") ? Response.json({ message: "x" }, { status: 403 }) : route(url)));
    expect(none.result.isError).toBeUndefined();
    expect(none.result.content[0]!.text).not.toContain("server_nick");
  });

  it("does nothing extra in DMs", async () => {
    const out = await call("read_messages", { channel_id: CH }, (url) => {
      if (url.endsWith(`/channels/${CH}`)) return Response.json({ id: CH, type: 1 });
      return route(url);
    });
    expect(out.urls.some((u) => u.includes("/members/"))).toBe(false);
  });

  it("get_member returns nickname and role names", async () => {
    const out = await call("get_member", { guild_id: GUILD, user_id: ALICE }, (url) => {
      if (url.endsWith(`/members/${ALICE}`)) return Response.json({ nick: "Alice (RoVer)", roles: ["9"], joined_at: "2025-01-01T00:00:00Z", user: { id: ALICE, username: "alice_2231", global_name: "Alice" } });
      if (url.endsWith(`/guilds/${GUILD}/roles`)) return Response.json([{ id: "9", name: "Verified" }]);
      return Response.json({}, { status: 404 });
    });
    expect(JSON.parse(out.result.content[0]!.text)).toMatchObject({ server_nick: "Alice (RoVer)", roles: ["Verified"], username: "alice_2231", display_name: "Alice" });
  });
});
