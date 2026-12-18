import { describe, expect, it } from "vitest";
import { createMcpHandler } from "agents/mcp/server";
import { DiscordClient, type Message } from "../src/discord";
import { checkTextStart, encodeEmoji } from "../src/format";
import { createServer } from "../src/tools";

const CHANNEL = "111111111111111111";
const MESSAGE = "222222222222222222";

const message: Message = {
  id: MESSAGE,
  channel_id: CHANNEL,
  type: 0,
  author: { id: "333333333333333333", username: "alice", global_name: "Alice A" },
  content: "Hello there, this is the original message text that is fairly long.",
  timestamp: "2026-10-14T12:00:00.000000+00:00",
};

interface Call {
  method: string;
  url: string;
  body?: string;
}

type Responder = (call: Call) => Response | Promise<Response>;

function fakeDiscord(responder: Responder) {
  const calls: Call[] = [];
  const client = new DiscordClient({
    token: "test-token",
    sleep: async () => {},
    fetch: async (url, init) => {
      const call = { method: init?.method ?? "GET", url, body: init?.body as string | undefined };
      calls.push(call);
      return responder(call);
    },
  });
  return { client, calls };
}

const json = (value: unknown, status = 200) => Response.json(value, { status });

async function callTool(client: DiscordClient, name: string, args: Record<string, unknown>) {
  const handler = createMcpHandler(() => createServer(client), { corsOptions: false });
  const request = new Request("http://localhost/mcp", {
    method: "POST",
    headers: { Host: "localhost", "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const response = await handler.fetch(request);
  const raw = await response.text();
  const data = raw.split("\n").find((line) => line.startsWith("data: "));
  const parsed = JSON.parse(data ? data.slice(6) : raw);
  return parsed.result as { content: { text: string }[]; isError?: boolean };
}

describe("delete_message", () => {
  it("refuses when the text does not match and never sends DELETE", async () => {
    const { client, calls } = fakeDiscord(() => json(message));
    const result = await callTool(client, "delete_message", {
      channel_id: CHANNEL,
      message_id: MESSAGE,
      expected_author: "alice",
      expected_text_start: "Something else entirely here",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("does not match");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("refuses when the author does not match", async () => {
    const { client, calls } = fakeDiscord(() => json(message));
    const result = await callTool(client, "delete_message", {
      channel_id: CHANNEL,
      message_id: MESSAGE,
      expected_author: "bob",
      expected_text_start: "Hello there, this is the original",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("expected_author does not match");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("deletes when author (display name) and text match", async () => {
    const { client, calls } = fakeDiscord((c) => (c.method === "DELETE" ? new Response(null, { status: 204 }) : json(message)));
    const result = await callTool(client, "delete_message", {
      channel_id: CHANNEL,
      message_id: MESSAGE,
      expected_author: "@Alice A",
      expected_text_start: "Hello there,  this is the original…",
    });
    expect(result.isError).toBeFalsy();
    expect(calls.map((c) => c.method)).toEqual(["GET", "DELETE"]);
  });
});

describe("edit_message", () => {
  it("refuses on mismatch without sending PATCH", async () => {
    const { client, calls } = fakeDiscord(() => json(message));
    const result = await callTool(client, "edit_message", {
      channel_id: CHANNEL,
      message_id: MESSAGE,
      expected_old_text_start: "Goodbye, this is not it at all",
      content: "new text",
    });
    expect(result.isError).toBe(true);
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("edits on match", async () => {
    const { client, calls } = fakeDiscord((c) => json(c.method === "PATCH" ? { ...message, content: "new text" } : message));
    const result = await callTool(client, "edit_message", {
      channel_id: CHANNEL,
      message_id: MESSAGE,
      expected_old_text_start: "Hello there, this is the original message",
      content: "new text",
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(calls[1]!.body!)).toEqual({ content: "new text" });
  });
});

describe("get_message", () => {
  it("falls back to the history endpoint when the single-message endpoint is refused", async () => {
    const { client, calls } = fakeDiscord((c) =>
      c.url.includes("around=") ? json([message]) : json({ code: 20002, message: "Only bots can use this endpoint" }, 403),
    );
    const result = await callTool(client, "get_message", { channel_id: CHANNEL, message_id: MESSAGE });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0]!.text).author.username).toBe("alice");
    expect(calls[1]!.url).toContain(`around=${MESSAGE}`);
  });
});

describe("read_messages", () => {
  it("returns oldest first and truncates long content", async () => {
    const newer = { ...message, id: "222222222222222223", content: "x".repeat(5000) };
    const { client, calls } = fakeDiscord(() => json([newer, message]));
    const result = await callTool(client, "read_messages", { channel_id: CHANNEL });
    const lines = result.content[0]!.text.split("\n").slice(1).map((l) => JSON.parse(l));
    expect(lines.map((m) => m.id)).toEqual([MESSAGE, "222222222222222223"]);
    expect(lines[1].content.length).toBeLessThan(800);
    expect(calls[0]!.url).toContain("limit=25");
  });
});

describe("request handling", () => {
  it("retries once after a 429 and then succeeds", async () => {
    let n = 0;
    const { client, calls } = fakeDiscord(() => (n++ === 0 ? json({ message: "rate", retry_after: 0.5, global: false }, 429) : json([])));
    const result = await callTool(client, "list_guilds", {});
    expect(result.isError).toBeFalsy();
    expect(calls.length).toBe(2);
  });

  it("gives up after a second 429", async () => {
    const { client, calls } = fakeDiscord(() => json({ message: "rate", retry_after: 1.5 }, 429));
    const result = await callTool(client, "list_guilds", {});
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("Rate limited");
    expect(calls.length).toBe(2);
  });

  it("never retries a send after a network failure", async () => {
    const { client, calls } = fakeDiscord(() => {
      throw new TypeError("network down");
    });
    const result = await callTool(client, "send_message", { channel_id: CHANNEL, content: "hi" });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("NOT retried");
    expect(calls.length).toBe(1);
  });

  it("sends the raw token, a reply reference and a nonce", async () => {
    const { client, calls } = fakeDiscord(() => json(message));
    await callTool(client, "send_message", { channel_id: CHANNEL, content: "hi", reply_to: MESSAGE });
    const body = JSON.parse(calls[0]!.body!);
    expect(body.message_reference.message_id).toBe(MESSAGE);
    expect(body.enforce_nonce).toBe(true);
    expect(body.allowed_mentions).toBeUndefined();
  });

  it("reports captcha and non-JSON blocks clearly", async () => {
    const captcha = fakeDiscord(() => json({ captcha_key: ["captcha-required"], captcha_sitekey: "x" }, 400));
    expect((await callTool(captcha.client, "list_guilds", {})).content[0]!.text).toContain("captcha");
    const blocked = fakeDiscord(() => new Response("<html><h1>Access denied</h1> Error 1020</html>", { status: 403 }));
    expect((await callTool(blocked.client, "list_guilds", {})).content[0]!.text).toContain("non-JSON");
  });
});

describe("helpers", () => {
  it("encodes emoji", () => {
    expect(encodeEmoji("👍")).toBe("%F0%9F%91%8D");
    expect(encodeEmoji("blobcat:123456789012345678")).toBe("blobcat%3A123456789012345678");
    expect(encodeEmoji("<a:blobcat:123456789012345678>")).toBe("blobcat%3A123456789012345678");
    expect(() => encodeEmoji(":thumbsup:")).toThrow(/shortcode/);
    expect(() => encodeEmoji("abc")).toThrow(/not an emoji/);
  });

  it("requires a meaningful prefix", () => {
    expect(checkTextStart("Hello there friend, how are you", "H", "x")).toMatch(/at least/);
    expect(checkTextStart("short", "short", "x")).toBeNull();
    expect(checkTextStart("", "", "x")).toBeNull();
  });
});

const FORUM = "444444444444444444";
const THREAD = "555555555555555555";
const CDN = "https://cdn.discordapp.com/attachments/111111111111111111/666666666666666666/memo.png?ex=1&is=2&hm=3&";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

const imageResponse = (bytes: Uint8Array, type = "image/png") =>
  new Response(bytes, { headers: { "Content-Type": type, "Content-Length": String(bytes.length) } });

describe("forum channels", () => {
  it("lists forum and media channels in list_channels", async () => {
    const { client } = fakeDiscord(() =>
      json([
        { id: "1", type: 0, name: "chat", position: 0 },
        { id: FORUM, type: 15, name: "help-posts", position: 1 },
        { id: "2", type: 16, name: "art", position: 2 },
        { id: "3", type: 2, name: "voice", position: 3 },
      ]),
    );
    const rows = JSON.parse((await callTool(client, "list_channels", { guild_id: CHANNEL })).content[0]!.text);
    expect(rows.map((r: { type: string }) => r.type)).toEqual(["text", "forum", "media"]);
  });

  it("lists posts with tag names and a first-post preview", async () => {
    const { client, calls } = fakeDiscord((c) =>
      c.url.includes("/threads/search")
        ? json({
            threads: [
              {
                id: THREAD,
                type: 11,
                name: "How do I deploy?",
                parent_id: FORUM,
                applied_tags: ["t1"],
                message_count: 4,
                last_message_id: "1562644070222925894",
                thread_metadata: { archived: true, create_timestamp: "2026-10-01T00:00:00+00:00" },
              },
            ],
            first_messages: [{ ...message, id: THREAD, channel_id: THREAD, content: "Question body" }],
            has_more: true,
            total_results: 9,
          })
        : json({ id: FORUM, type: 15, name: "help-posts", guild_id: CHANNEL, available_tags: [{ id: "t1", name: "Solved" }] }),
    );
    const result = await callTool(client, "list_threads", { channel_id: FORUM });
    expect(result.isError).toBeFalsy();
    const [header, line, more] = result.content[0]!.text.split("\n");
    expect(header).toContain("posts 1-1 of 9");
    expect(JSON.parse(line!)).toMatchObject({
      thread_id: THREAD,
      name: "How do I deploy?",
      tags: ["Solved"],
      archived: true,
      started_by: "alice",
      first_post: "Question body",
    });
    expect(more).toContain("offset 1");
    expect(calls[1]!.url).toContain("sort_by=last_message_time");
  });

  it("falls back to active threads when the search endpoint is refused", async () => {
    const { client } = fakeDiscord((c) => {
      if (c.url.includes("/threads/search")) return json({ code: 0, message: "403: Forbidden" }, 403);
      if (c.url.includes("/threads/active")) {
        return json({ threads: [{ id: THREAD, type: 11, name: "Active post", parent_id: FORUM }, { id: "9", type: 11, name: "Other forum", parent_id: "8" }] });
      }
      return json({ id: FORUM, type: 15, name: "help-posts", guild_id: CHANNEL });
    });
    const text = (await callTool(client, "list_threads", { channel_id: FORUM })).content[0]!.text;
    expect(text).toContain("Active post");
    expect(text).not.toContain("Other forum");
  });

  it("refuses ordinary channels and hints at list_threads for forums", async () => {
    const voice = fakeDiscord(() => json({ id: CHANNEL, type: 2, name: "voice" }));
    const notThreaded = await callTool(voice.client, "list_threads", { channel_id: CHANNEL });
    expect(notThreaded.isError).toBe(true);
    expect(notThreaded.content[0]!.text).toContain("cannot have threads");

    const forum = fakeDiscord((c) => (c.url.includes("/messages") ? json([]) : json({ id: FORUM, type: 15, name: "help-posts" })));
    const read = await callTool(forum.client, "read_messages", { channel_id: FORUM });
    expect(read.isError).toBeFalsy();
    expect(read.content[0]!.text).toContain("list_threads");

    const emptyText = fakeDiscord((c) => (c.url.includes("/messages") ? json([]) : json({ id: CHANNEL, type: 0, name: "chat" })));
    expect((await callTool(emptyText.client, "read_messages", { channel_id: CHANNEL })).content[0]!.text).toBe("No messages.");

    const legacy = fakeDiscord(() => json({ code: 50024, message: "Cannot execute action on this channel type" }, 400));
    expect((await callTool(legacy.client, "read_messages", { channel_id: FORUM })).content[0]!.text).toContain("list_threads");
  });
});

describe("view_image", () => {
  const withImage = { ...message, attachments: [{ url: CDN, filename: "memo.png", content_type: "image/png" }] };

  it("returns an image content block and never sends the token to the CDN", async () => {
    const { client, calls } = fakeDiscord((c) => (c.url.startsWith("https://cdn.discordapp.com") ? imageResponse(PNG) : json(withImage)));
    const result = (await callTool(client, "view_image", { channel_id: CHANNEL, message_id: MESSAGE })) as unknown as {
      isError?: boolean;
      content: { type: string; data?: string; mimeType?: string; text?: string }[];
    };
    expect(result.isError).toBeFalsy();
    expect(result.content[0]!.text).toContain("memo.png");
    expect(result.content[1]).toEqual({ type: "image", data: btoa(String.fromCharCode(...PNG)), mimeType: "image/png" });
    expect(calls[1]!.url).toBe(CDN);
  });

  it("sends no Authorization header to the CDN", async () => {
    const seen: (RequestInit | undefined)[] = [];
    const client = new DiscordClient({
      token: "secret-token",
      fetch: async (url, init) => {
        if (url.startsWith("https://cdn.discordapp.com")) {
          seen.push(init);
          return imageResponse(PNG);
        }
        return json(withImage);
      },
    });
    await callTool(client, "view_image", { channel_id: CHANNEL, message_id: MESSAGE });
    expect(JSON.stringify(seen[0]!.headers)).not.toContain("secret-token");
    expect(seen[0]!.redirect).toBe("manual");
  });

  it("downscales through the media proxy when the original is too large", async () => {
    const big = new Uint8Array(4_000_000);
    const { client, calls } = fakeDiscord((c) => {
      if (c.url.startsWith("https://media.discordapp.net")) return imageResponse(PNG, "image/webp");
      if (c.url.startsWith("https://cdn.discordapp.com")) return imageResponse(big);
      return json(withImage);
    });
    const result = await callTool(client, "view_image", { channel_id: CHANNEL, message_id: MESSAGE });
    expect(result.isError).toBeFalsy();
    expect(result.content[0]!.text).toContain("downscaled");
    expect(calls[2]!.url).toContain("width=1600");
  });

  it("reports messages without images and bad indexes", async () => {
    const none = fakeDiscord(() => json(message));
    expect((await callTool(none.client, "view_image", { channel_id: CHANNEL, message_id: MESSAGE })).content[0]!.text).toContain("no images");
    const some = fakeDiscord(() => json(withImage));
    expect((await callTool(some.client, "view_image", { channel_id: CHANNEL, message_id: MESSAGE, index: 3 })).content[0]!.text).toContain("index must be 0 to 0");
  });

  it("refuses non-Discord hosts and non-image files", async () => {
    const evil = fakeDiscord(() => json({ ...message, attachments: [{ url: "https://evil.example/a.png", content_type: "image/png" }] }));
    const refused = await callTool(evil.client, "view_image", { channel_id: CHANNEL, message_id: MESSAGE });
    expect(refused.isError).toBe(true);
    expect(evil.calls.length).toBe(1);

    const html = fakeDiscord((c) => (c.url.startsWith("https://cdn.discordapp.com") ? new Response("<html>", { headers: { "Content-Type": "text/html" } }) : json(withImage)));
    expect((await callTool(html.client, "view_image", { channel_id: CHANNEL, message_id: MESSAGE })).content[0]!.text).toContain("not a PNG");
  });

  it("opens link-preview images from embeds and lists them in read_messages", async () => {
    const proxy = "https://images-ext-1.discordapp.net/external/abc/https/example.com/pic.jpg";
    const embedded = { ...message, embeds: [{ type: "image", thumbnail: { url: "https://example.com/pic.jpg", proxy_url: proxy } }] };
    const { client, calls } = fakeDiscord((c) => (c.url === proxy ? imageResponse(PNG, "image/jpeg") : json(c.url.includes("/messages?") ? [embedded] : embedded)));
    const listed = await callTool(client, "read_messages", { channel_id: CHANNEL });
    expect(JSON.parse(listed.content[0]!.text.split("\n")[1]!).embed_images).toEqual([proxy]);
    const result = await callTool(client, "view_image", { channel_id: CHANNEL, message_id: MESSAGE });
    expect(result.isError).toBeFalsy();
    expect(calls.at(-1)!.url).toBe(proxy);
  });
});

describe("embeds", () => {
  const embedded: Message = {
    ...message,
    content: "",
    embeds: [
      {
        type: "rich",
        author: { name: "Harrison Bot" },
        title: "Council Ordinance 3-43",
        url: "https://example.com/co-3-43",
        description: "The ordinance was **vetoed** and returned to the council.",
        timestamp: "2026-10-22T01:49:38.864000+00:00",
        footer: { text: "Office of the County Executive" },
        fields: [
          { name: "Status", value: "Vetoed" },
          { name: "Sponsor", value: "Council" },
        ],
      },
      { type: "image", thumbnail: { url: "https://cdn.discordapp.com/x.png", proxy_url: "https://media.discordapp.net/x.png" } },
    ],
  };

  it("returns embed text from read_messages and get_message, skipping image-only embeds", async () => {
    const { client } = fakeDiscord((c) => json(c.url.includes("/messages?") ? [embedded] : embedded));
    const listed = JSON.parse((await callTool(client, "read_messages", { channel_id: CHANNEL })).content[0]!.text.split("\n")[1]!);
    expect(listed.embeds).toEqual([
      {
        author: "Harrison Bot",
        title: "Council Ordinance 3-43",
        url: "https://example.com/co-3-43",
        description: "The ordinance was **vetoed** and returned to the council.",
        fields: [
          { name: "Status", value: "Vetoed" },
          { name: "Sponsor", value: "Council" },
        ],
        footer: "Office of the County Executive",
        timestamp: "2026-10-22T01:49:38.864Z",
      },
    ]);
    expect(listed.embed_images).toEqual(["https://media.discordapp.net/x.png"]);

    const single = JSON.parse((await callTool(client, "get_message", { channel_id: CHANNEL, message_id: MESSAGE })).content[0]!.text);
    expect(single.embeds[0].title).toBe("Council Ordinance 3-43");
  });

  it("truncates long embed text in lists but not in get_message", async () => {
    const long: Message = { ...message, embeds: [{ description: "d".repeat(3000), fields: Array.from({ length: 14 }, (_, i) => ({ name: `f${i}`, value: "v" })) }] };
    const { client } = fakeDiscord((c) => json(c.url.includes("/messages?") ? [long] : long));
    const listed = JSON.parse((await callTool(client, "read_messages", { channel_id: CHANNEL })).content[0]!.text.split("\n")[1]!);
    expect(listed.embeds[0].description.length).toBeLessThan(900);
    expect(listed.embeds[0].fields.length).toBe(10);
    expect(listed.embeds[0].more_fields).toBe(4);

    const single = JSON.parse((await callTool(client, "get_message", { channel_id: CHANNEL, message_id: MESSAGE })).content[0]!.text);
    expect(single.embeds[0].description.length).toBe(3000);
    expect(single.embeds[0].fields.length).toBe(14);
  });

  it("includes embeds of forwarded messages", async () => {
    const forwarded: Message = { ...message, message_snapshots: [{ message: { content: "fwd", embeds: [{ title: "Inside" }] } }] };
    const { client } = fakeDiscord(() => json(forwarded));
    const single = JSON.parse((await callTool(client, "get_message", { channel_id: CHANNEL, message_id: MESSAGE })).content[0]!.text);
    expect(single.forwarded.embeds).toEqual([{ title: "Inside" }]);
  });
});

describe("threads in text channels", () => {
  const thread = (id: string, name: string, archived: boolean) => ({
    id,
    type: 11,
    name,
    parent_id: CHANNEL,
    message_count: 3,
    last_message_id: id,
    thread_metadata: { archived, create_timestamp: "2026-10-01T00:00:00+00:00" },
  });

  it("lists active and archived threads of a text channel, and can filter to archived", async () => {
    const { client, calls } = fakeDiscord((c) =>
      c.url.includes("/threads/search")
        ? json({ threads: [thread("700000000000000002", "New thread", false), thread("700000000000000001", "Old thread", true)], first_messages: [], has_more: false, total_results: 2 })
        : json({ id: CHANNEL, type: 0, name: "general", guild_id: "800000000000000001" }),
    );
    const all = await callTool(client, "list_threads", { channel_id: CHANNEL });
    const [header, ...lines] = all.content[0]!.text.split("\n");
    expect(header).toContain("threads 1-2 of 2");
    expect(lines.map((l) => JSON.parse(l).name)).toEqual(["New thread", "Old thread"]);
    expect(JSON.parse(lines[1]!).archived).toBe(true);
    expect(calls[1]!.url).not.toContain("archived=");

    await callTool(client, "list_threads", { channel_id: CHANNEL, archived_only: true });
    expect(calls[3]!.url).toContain("archived=true");
  });

  it("falls back to active plus archived lists when search is refused", async () => {
    const { client } = fakeDiscord((c) => {
      if (c.url.includes("/threads/search")) return json({ code: 0, message: "403: Forbidden" }, 403);
      if (c.url.includes("/threads/active")) return json({ threads: [thread("700000000000000002", "Active one", false), { ...thread("9", "Elsewhere", false), parent_id: "1" }] });
      if (c.url.includes("/threads/archived/public")) return json({ threads: [thread("700000000000000001", "Archived one", true)], has_more: false });
      return json({ id: CHANNEL, type: 0, name: "general", guild_id: "800000000000000001" });
    });
    const text = (await callTool(client, "list_threads", { channel_id: CHANNEL })).content[0]!.text;
    expect(text).toContain("Active one");
    expect(text).toContain("Archived one");
    expect(text).not.toContain("Elsewhere");
  });
});

describe("bot components", () => {
  const BOT = { id: "900000000000000001", username: "Tickets v2", global_name: null };
  const GUILD = "800000000000000001";
  const withButtons = {
    ...message,
    author: BOT,
    application_id: "900000000000000001",
    flags: 0,
    content: "Open a ticket",
    components: [
      {
        type: 1,
        components: [
          { type: 2, style: 3, label: "Open ticket", custom_id: "ticket:open" },
          { type: 2, style: 4, label: "Close", custom_id: "ticket:close", disabled: true },
          { type: 2, style: 5, label: "Docs", url: "https://example.com/docs" },
          { type: 2, style: 2, label: "Retry", custom_id: "retry:1" },
          { type: 2, style: 2, label: "Retry", custom_id: "retry:2" },
        ],
      },
      {
        type: 1,
        components: [
          {
            type: 3,
            custom_id: "role:pick",
            placeholder: "Choose a role",
            min_values: 1,
            max_values: 2,
            options: [
              { label: "Gamer", value: "r1", description: "Plays games" },
              { label: "Artist", value: "r2" },
            ],
          },
        ],
      },
      { type: 17, components: [{ type: 9, components: [{ type: 10, content: "hi" }], accessory: { type: 2, style: 1, label: "Nested", custom_id: "nested:1" } }] },
    ],
  };

  function bot(extra?: Responder) {
    let clicked = false;
    return fakeDiscord(async (c) => {
      if (extra) return extra(c);
      if (c.method === "POST" && c.url.endsWith("/interactions")) {
        clicked = true;
        return new Response(null, { status: 204 });
      }
      if (c.url.includes("/messages?")) return json(clicked ? [{ ...message, id: "222222222222222299", author: BOT, content: "Ticket created: #ticket-1" }] : []);
      if (c.url.includes("/messages/")) return json(clicked ? { ...withButtons, content: "Ticket opened" } : withButtons);
      return json({ id: CHANNEL, type: 0, name: "tickets", guild_id: GUILD });
    });
  }

  it("lists buttons and menus, including nested ones, in get_message", async () => {
    const { client } = bot();
    const result = JSON.parse((await callTool(client, "get_message", { channel_id: CHANNEL, message_id: MESSAGE })).content[0]!.text);
    const labels = result.components.map((c: { label?: string; select_type?: string }) => c.label ?? c.select_type);
    expect(labels).toEqual(["Open ticket", "Close", "Docs", "Retry", "Retry", "string", "Nested"]);
    expect(result.components[1].disabled).toBe(true);
    expect(result.components[5].options[0]).toEqual({ label: "Gamer", value: "r1", description: "Plays games" });
  });

  it("presses a button with the right interaction payload and reports what changed", async () => {
    const { client, calls } = bot();
    const result = await callTool(client, "click_button", { channel_id: CHANNEL, message_id: MESSAGE, expected_author: "tickets v2", button: "open TICKET" });
    expect(result.isError).toBeFalsy();
    const post = calls.find((c) => c.method === "POST")!;
    const body = JSON.parse(post.body!);
    expect(body).toMatchObject({
      type: 3,
      guild_id: GUILD,
      channel_id: CHANNEL,
      message_id: MESSAGE,
      application_id: BOT.id,
      message_flags: 0,
      data: { component_type: 2, custom_id: "ticket:open" },
    });
    expect(body.session_id).toMatch(/^[0-9a-f]{32}$/);
    const text = result.content[0]!.text;
    expect(text).toContain("The message changed");
    expect(text).toContain("Ticket created: #ticket-1");
    expect(text).toContain("ephemeral");
  });

  it("omits guild_id in a DM", async () => {
    const { client, calls } = fakeDiscord((c) => {
      if (c.method === "POST") return new Response(null, { status: 204 });
      if (c.url.includes("/messages?")) return json([]);
      if (c.url.includes("/messages/")) return json(withButtons);
      return json({ id: CHANNEL, type: 1 });
    });
    await callTool(client, "click_button", { channel_id: CHANNEL, message_id: MESSAGE, expected_author: BOT.id, button: "ticket:open" });
    expect("guild_id" in JSON.parse(calls.find((c) => c.method === "POST")!.body!)).toBe(false);
  });

  it("refuses without sending anything when the check fails", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ expected_author: "someone-else", button: "Open ticket" }, "expected_author does not match"],
      [{ expected_author: BOT.username, button: "Nope" }, "No button matches"],
      [{ expected_author: BOT.username, button: "Close" }, "disabled"],
      [{ expected_author: BOT.username, button: "Retry" }, "Pass the custom_id"],
      [{ expected_author: BOT.username, button: "Docs" }, "https://example.com/docs"],
    ];
    for (const [args, expected] of cases) {
      const { client, calls } = bot();
      const result = await callTool(client, "click_button", { channel_id: CHANNEL, message_id: MESSAGE, ...args });
      expect(result.content[0]!.text).toContain(expected);
      expect(calls.some((c) => c.method === "POST")).toBe(false);
    }
  });

  it("clicks a nested button and a duplicate label by custom_id", async () => {
    const { client, calls } = bot();
    await callTool(client, "click_button", { channel_id: CHANNEL, message_id: MESSAGE, expected_author: BOT.username, button: "retry:2" });
    expect(JSON.parse(calls.find((c) => c.method === "POST")!.body!).data.custom_id).toBe("retry:2");
    const nested = bot();
    await callTool(nested.client, "click_button", { channel_id: CHANNEL, message_id: MESSAGE, expected_author: BOT.username, button: "Nested" });
    expect(JSON.parse(nested.calls.find((c) => c.method === "POST")!.body!).data.custom_id).toBe("nested:1");
  });

  it("chooses menu options by label and validates counts", async () => {
    const { client, calls } = bot();
    const ok = await callTool(client, "select_option", { channel_id: CHANNEL, message_id: MESSAGE, expected_author: BOT.username, select: "choose a role", values: ["gamer", "r2"] });
    expect(ok.isError).toBeFalsy();
    expect(JSON.parse(calls.find((c) => c.method === "POST")!.body!).data).toEqual({ component_type: 3, custom_id: "role:pick", values: ["r1", "r2"] });

    for (const [values, expected] of [
      [["Nonexistent"], "is not an option"],
      [["r1", "r2", "r3"], "takes 1 to 2"],
    ] as [string[], string][]) {
      const refused = bot();
      const result = await callTool(refused.client, "select_option", { channel_id: CHANNEL, message_id: MESSAGE, expected_author: BOT.username, select: "role:pick", values });
      expect(result.content[0]!.text).toContain(expected);
      expect(refused.calls.some((c) => c.method === "POST")).toBe(false);
    }
  });

  it("reports a Discord refusal of the interaction clearly", async () => {
    const { client } = bot((c) => {
      if (c.method === "POST") return json({ code: 50035, message: "Invalid Form Body", errors: { session_id: { _errors: [{ message: "Invalid session" }] } } }, 400);
      if (c.url.includes("/messages/")) return json(withButtons);
      return json({ id: CHANNEL, type: 0, guild_id: GUILD });
    });
    const result = await callTool(client, "click_button", { channel_id: CHANNEL, message_id: MESSAGE, expected_author: BOT.username, button: "ticket:open" });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("session_id");
  });
});
