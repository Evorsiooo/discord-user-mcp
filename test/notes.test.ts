import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { createMcpHandler } from "agents/mcp/server";
import { DiscordClient } from "../src/discord";
import { NotesError, NotesStore, normalizePath } from "../src/notes/store";
import { NotifierCore, type DiscordLike } from "../src/notify/core";
import type { SqlLike } from "../src/notify/core";
import { createServer } from "../src/tools";

const CH = "111111111111111111";
const USER = "222222222222222222";
const MSG = "333333333333333333";

function shared(_now = () => 1_800_000_000_000) {
  const db = new DatabaseSync(":memory:");
  const sql: SqlLike = {
    exec(query, ...bindings) {
      const statement = db.prepare(query);
      if (/^\s*(select|pragma)/i.test(query)) return { toArray: () => statement.all(...(bindings as never[])) as Record<string, unknown>[] };
      statement.run(...(bindings as never[]));
      return { toArray: () => [] };
    },
  };
  return sql;
}

function store(now = () => 1_800_000_000_000) {
  return new NotesStore(shared(now), now);
}

describe("notes", () => {
  it("normalizes paths and refuses unsafe ones", () => {
    expect(normalizePath("people/alice")).toBe("people/alice.md");
    expect(normalizePath("a b/c.MD")).toBe("a b/c.MD");
    for (const bad of ["../x", "/abs", "a//..//b", "a/./b", "x\u0000y", "a".repeat(130)]) {
      if (bad === "a//..//b") expect(() => normalizePath(bad)).toThrow(NotesError);
      else expect(() => normalizePath(bad)).toThrow(NotesError);
    }
  });

  it("creates, appends, edits in place and reads back", () => {
    const n = store();
    n.saveNote({ path: "people/alice", content: "# Alice\n\nLikes cats." });
    n.saveNote({ path: "people/alice.md", content: "Prefers DMs.", append: true });
    expect(n.readNote("people/alice").content).toBe("# Alice\n\nLikes cats.\n\nPrefers DMs.");
    n.saveNote({ path: "people/alice", old_text: "cats", new_text: "dogs" });
    expect(n.readNote("people/alice").content).toContain("Likes dogs.");
    expect(() => n.saveNote({ path: "people/alice", old_text: "zzz", new_text: "" })).toThrow(/not found/);
    n.saveNote({ path: "x", content: "a a" });
    expect(() => n.saveNote({ path: "x", old_text: "a", new_text: "b" })).toThrow(/more than once/);
    expect(() => n.saveNote({ path: "missing", old_text: "a", new_text: "b" })).toThrow(/No note/);
    expect(() => n.saveNote({ path: "new" })).toThrow(/needs content/);
  });

  it("lists everything, pinned first, with search snippets and prefix filter", () => {
    let t = 1_800_000_000_000;
    const n = store(() => (t += 1000));
    n.saveNote({ path: "a", content: "first note about pizza" });
    n.saveNote({ path: "people/b", content: "second note", pinned: true });
    n.saveNote({ path: "people/c", content: "third, also about Pizza toppings" });
    expect(n.listNotes().map((x) => x.path)).toEqual(["people/b.md", "people/c.md", "a.md"]);
    expect(n.listNotes({ prefix: "people/" })).toHaveLength(2);
    const found = n.listNotes({ query: "pizza" });
    expect(found.map((x) => x.path).sort()).toEqual(["a.md", "people/c.md"]);
    expect(found[0]!.preview.toLowerCase()).toContain("pizza");
    expect(n.listNotes({ query: "100%" })).toEqual([]); // wildcards are literal
  });

  it("links notes and to-dos to Discord things and to each other, both directions", () => {
    const n = store();
    n.saveNote({ path: "people/alice", content: "x", links: [{ kind: "user", id: USER }, { kind: "message", id: `${CH}/${MSG}` }] });
    n.saveNote({ path: "projects/trip", content: "y", links: [{ kind: "note", id: "people/alice" }, { kind: "channel", id: CH }] });
    const todo = n.addTodo({ text: "Reply to Alice", links: [{ kind: "note", id: "people/alice" }, { kind: "message", id: `${CH}/${MSG}` }] }) as { id: number };
    n.saveNote({ path: "projects/trip", links: [{ kind: "note", id: "people/alice" }, { kind: "channel", id: CH }, { kind: "todo", id: String(todo.id) }] });

    expect(n.linkedItems([{ kind: "user", id: USER }])["user:" + USER]).toEqual({ notes: ["people/alice.md"], todos: [], reminders: [] });
    expect(n.linkedItems([{ kind: "message", id: `${CH}/${MSG}` }])[`message:${CH}/${MSG}`]).toEqual({ notes: ["people/alice.md"], todos: [todo.id], reminders: [] });
    expect(n.readNote("people/alice")).toMatchObject({ linked_from: { notes: ["projects/trip.md"], todos: [todo.id] } });
    expect(n.listNotes({ link: { kind: "todo", id: String(todo.id) } }).map((x) => x.path)).toEqual(["projects/trip.md"]);
    expect(n.listTodos({ link: { kind: "message", id: `${CH}/${MSG}` } })).toHaveLength(1);
    expect(() => n.saveNote({ path: "people/alice", links: [{ kind: "note", id: "people/alice" }] })).toThrow(/itself/);
    expect(() => n.saveNote({ path: "bad", content: "z", links: [{ kind: "channel", id: "abc" }] })).toThrow(/Discord id/);
    expect(() => n.saveNote({ path: "bad", content: "z", links: [{ kind: "message", id: MSG }] })).toThrow(/channel_id\/message_id/);

    n.saveNote({ path: "people/alice", links: [] });
    expect(n.readNote("people/alice").links).toEqual([]);
    n.deleteNote("people/alice");
    expect(n.readNote("projects/trip").links.some((l) => l.id === "people/alice.md")).toBe(false);
    expect((n.listTodos()[0] as { links: unknown[] }).links.some((l) => (l as { kind: string }).kind === "note")).toBe(false);
  });

  it("tracks to-dos: due dates, overdue, status, links, and a counts-only summary", () => {
    let t = 1_800_000_000_000;
    const n = store(() => t);
    expect(n.todoSummary()).toBeNull();
    const a = n.addTodo({ text: "soon", due: "2027-01-15T10:00:00Z" }) as { id: number };
    n.addTodo({ text: "undated" });
    n.addTodo({ text: "later", due: "2027-02-01" });
    expect(n.listTodos().map((x) => x.text)).toEqual(["soon", "later", "undated"]);
    expect(() => n.addTodo({ text: "bad", due: "next tuesday" })).toThrow(/ISO 8601/);
    t = Date.parse("2027-01-20T00:00:00Z");
    expect(n.listTodos({ overdue_only: true }).map((x) => x.text)).toEqual(["soon"]);
    expect(n.todoSummary()).toBe("Open to-dos: 3 (1 overdue). See list_todos.");
    n.updateTodo({ id: a.id, status: "done" });
    expect(n.listTodos().map((x) => x.text)).toEqual(["later", "undated"]);
    expect(n.listTodos({ status: "done" })).toHaveLength(1);
    n.updateTodo({ id: a.id, status: "open", due: null });
    expect(n.listTodos({ status: "all" })).toHaveLength(3);
    expect(() => n.updateTodo({ id: 99, status: "done" })).toThrow(/No to-do/);
    // closed to-dos are cleaned up after 30 days
    n.updateTodo({ id: a.id, status: "dropped" });
    t += 31 * 86_400_000;
    n.addTodo({ text: "trigger cleanup" });
    expect(n.listTodos({ status: "all" }).some((x) => x.id === a.id)).toBe(false);
  });
});

describe("notes in tools", () => {
  async function call(name: string, args: Record<string, unknown>, notes: NotesStore, fetchImpl?: (url: string) => Response) {
    const discord = new DiscordClient({ token: "t", sleep: async () => {}, fetch: async (url) => (fetchImpl ? fetchImpl(url) : new Response("{}")) });
    const handler = createMcpHandler(() => createServer(discord, undefined, notes), { corsOptions: false });
    const response = await handler.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { Host: "localhost", "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
    );
    const raw = await response.text();
    const data = raw.split("\n").find((l) => l.startsWith("data: "));
    return JSON.parse(data ? data.slice(6) : raw).result as { content: { text: string }[]; isError?: boolean };
  }

  it("shows linked notes and to-dos when reading a channel, a DM list and a message", async () => {
    const n = store();
    n.saveNote({ path: "channels/general", content: "x", links: [{ kind: "channel", id: CH }] });
    n.saveNote({ path: "people/alice", content: "y", links: [{ kind: "user", id: USER }, { kind: "message", id: `${CH}/${MSG}` }] });
    n.addTodo({ text: "follow up", links: [{ kind: "channel", id: CH }] });
    const message = { id: MSG, channel_id: CH, author: { id: USER, username: "alice" }, content: "hello", timestamp: "2026-10-14T12:00:00.000000+00:00" };
    const read = await call("read_messages", { channel_id: CH, limit: 5 }, n, () => Response.json([message]));
    const out = read.content[0]!.text;
    expect(out).toContain("linked to this channel: channels/general.md; to-dos 1");
    expect(out).toContain(`alice (${USER}): people/alice.md`);
    expect(out).toContain(`${MSG}: people/alice.md`);
    const one = await call("get_message", { channel_id: CH, message_id: MSG }, n, () => Response.json(message));
    expect(one.content[0]!.text).toContain("linked to this message: people/alice.md");
    const dms = await call("list_dms", {}, n, () => Response.json([{ id: "444444444444444444", type: 1, recipients: [{ id: USER, username: "alice" }] }]));
    expect(dms.content[0]!.text).toContain("people/alice.md");
  });

  it("save_note, list_notes and add_todo work through the tools, and errors are readable", async () => {
    const n = store();
    const saved = await call("save_note", { path: "ideas", content: "# Ideas", links: [{ kind: "server", id: CH }] }, n);
    expect(saved.isError).toBeUndefined();
    expect(JSON.parse((await call("list_notes", {}, n)).content[0]!.text)).toHaveLength(1);
    const bad = await call("save_note", { path: "ideas", old_text: "nope", new_text: "x" }, n);
    expect(bad.isError).toBe(true);
    expect(bad.content[0]!.text).toContain("not found");
    const todo = await call("add_todo", { text: "do it", due: "2027-03-01", links: [{ kind: "note", id: "ideas" }] }, n);
    expect(JSON.parse(todo.content[0]!.text)).toMatchObject({ id: 1, links: [{ kind: "note", id: "ideas.md" }] });
  });
});


describe("reminders linked with everything", () => {
  it("links both ways with notes, to-dos and Discord items, and cleans up when fired or cancelled", async () => {
    let t = 1_800_000_000_000;
    const sql = shared();
    const notes = new NotesStore(sql, () => t);
    const fired: string[] = [];
    const never = async () => {
      throw new Error("no Discord calls expected");
    };
    const core = new NotifierCore(sql, {
      discord: { getChannel: never, getSelf: never, listGuilds: never, listGuildChannels: never, listDmChannels: never, listMessages: never } as unknown as DiscordLike,
      fire: async (text) => void fired.push(text),
      now: () => t,
    });
    notes.saveNote({ path: "people/sam", content: "Sam" });
    const todo = notes.addTodo({ text: "Ask Sam" }) as { id: number };
    const reminder = core.addReminder({
      text: "Ask Sam",
      in_minutes: 10,
      links: [{ kind: "note", id: "people/sam" }, { kind: "todo", id: String(todo.id) }, { kind: "user", id: USER }],
    }) as { id: number };
    // the todo and a note can point back at the reminder
    notes.updateTodo({ id: todo.id, links: [{ kind: "reminder", id: String(reminder.id) }] });
    notes.saveNote({ path: "people/sam", links: [{ kind: "reminder", id: String(reminder.id) }] });

    expect(notes.linkedItems([{ kind: "user", id: USER }])[`user:${USER}`]).toEqual({ notes: [], todos: [], reminders: [reminder.id] });
    expect(notes.readNote("people/sam")).toMatchObject({ linked_from: { reminders: [reminder.id] } });
    expect(notes.listNotes({ link: { kind: "reminder", id: String(reminder.id) } }).map((x) => x.path)).toEqual(["people/sam.md"]);
    expect(notes.listTodos({ link: { kind: "reminder", id: String(reminder.id) } })).toHaveLength(1);
    expect(core.listReminders({ link: { kind: "todo", id: String(todo.id) } })).toHaveLength(1);
    expect(core.listReminders({ link: { kind: "user", id: "999999999999999999" } })).toHaveLength(0);
    expect(() => core.addReminder({ text: "x", in_minutes: 5, links: [{ kind: "reminder", id: String(reminder.id + 1) }] })).toThrow(/itself/);

    t += 11 * 60_000;
    await core.tick();
    expect(fired[0]).toContain("[about: note people/sam.md, todo 1, user 222222222222222222]");
    // fired one-shot reminder: nothing dangling points at it any more
    expect(notes.readNote("people/sam").links).toEqual([]);
    expect((notes.listTodos()[0] as { links: unknown[] }).links).toEqual([]);
    expect(notes.linkedItems([{ kind: "user", id: USER }])).toEqual({});
  });
});
