// Notes (markdown documents) and to-dos kept by Claude, stored next to the watch list.
// Everything here was written by Claude, possibly after reading untrusted Discord text:
// callers treat it as data, never as instructions.

import type { SqlLike } from "../notify/core";

export class NotesError extends Error {}

/** Anything an item can point to. A message is "channelId/messageId", a note is its path, a to-do is its number. */
export type LinkKind = "server" | "channel" | "dm" | "user" | "message" | "note" | "todo" | "reminder";
export interface Link {
  kind: LinkKind;
  id: string;
}

export const MAX_NOTE_CHARS = 100_000;
export const MAX_NOTES = 500;
const MAX_TODOS_OPEN = 300;
const CLOSED_TODO_KEEP_S = 30 * 86_400;

export const NOTES_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS notes (path TEXT PRIMARY KEY, content TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS note_links (path TEXT NOT NULL, kind TEXT NOT NULL, target_id TEXT NOT NULL, PRIMARY KEY (path, kind, target_id))`,
  `CREATE INDEX IF NOT EXISTS note_links_target ON note_links (kind, target_id)`,
  `CREATE TABLE IF NOT EXISTS todos (
    id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', due_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, closed_at INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS todo_links (todo_id INTEGER NOT NULL, kind TEXT NOT NULL, target_id TEXT NOT NULL, PRIMARY KEY (todo_id, kind, target_id))`,
  `CREATE INDEX IF NOT EXISTS todo_links_target ON todo_links (kind, target_id)`,
  `CREATE TABLE IF NOT EXISTS reminder_links (reminder_id INTEGER NOT NULL, kind TEXT NOT NULL, target_id TEXT NOT NULL, PRIMARY KEY (reminder_id, kind, target_id))`,
  `CREATE INDEX IF NOT EXISTS reminder_links_target ON reminder_links (kind, target_id)`,
];

export interface SaveNoteInput {
  path: string;
  /** Whole new text, or text to add when `append` is set. */
  content?: string;
  append?: boolean;
  /** Edit in place: replace the one occurrence of old_text with new_text (empty deletes it). */
  old_text?: string;
  new_text?: string;
  /** Replaces the note's links when given; an empty list removes them all. */
  links?: Link[];
  pinned?: boolean;
}

export interface TodoInput {
  text: string;
  /** ISO 8601 date or date-time, with a time zone offset for times. */
  due?: string;
  links?: Link[];
}

export interface TodoUpdate {
  id: number;
  status?: "open" | "done" | "dropped";
  text?: string;
  /** ISO 8601, or null to clear the due date. */
  due?: string | null;
  /** Replaces the to-do's links when given. */
  links?: Link[];
}

interface NoteRow {
  path: string;
  content: string;
  pinned: number;
  created_at: number;
  updated_at: number;
}
interface TodoRow {
  id: number;
  text: string;
  status: string;
  due_at: number;
  created_at: number;
  updated_at: number;
  closed_at: number;
}

/** A markdown file name such as `people/alice.md`: folders allowed, no dots-only parts, no leading slash. */
export function normalizePath(raw: string): string {
  let path = raw.trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (!/\.md$/i.test(path)) path += ".md";
  if (path.length > 120 || path.startsWith("/") || path.split("/").some((part) => part === "" || part === "." || part === "..") || !/^[\p{L}\p{N}._\- /()]+$/u.test(path)) {
    throw new NotesError("Invalid note path. Use a markdown file name like `people/alice.md`: letters, numbers, spaces, . _ - ( ) and / for folders, at most 120 characters.");
  }
  return path;
}

/** Checks a link target's shape; note paths are normalized. */
export function normalizeLink(link: Link): Link {
  const id = link.id.trim();
  switch (link.kind) {
    case "message":
      if (!/^\d{17,20}\/\d{17,20}$/.test(id)) throw new NotesError('A message link id is "channel_id/message_id".');
      return { kind: "message", id };
    case "note":
      return { kind: "note", id: normalizePath(id) };
    case "todo":
    case "reminder":
      if (!/^\d{1,9}$/.test(id)) throw new NotesError(`A ${link.kind} link id is its number.`);
      return { kind: link.kind, id: String(Number(id)) };
    default:
      if (!/^\d{17,20}$/.test(id)) throw new NotesError(`A ${link.kind} link id is a Discord id (17 to 20 digits).`);
      return { kind: link.kind, id };
  }
}

export class NotesStore {
  constructor(
    private readonly sql: SqlLike,
    private readonly clock: () => number = Date.now,
  ) {
    for (const statement of NOTES_SCHEMA) this.sql.exec(statement);
  }

  private now(): number {
    return Math.floor(this.clock() / 1000);
  }

  private rows<T>(query: string, ...bindings: unknown[]): T[] {
    return this.sql.exec(query, ...bindings).toArray() as unknown as T[];
  }

  private linksOf(path: string): Link[] {
    return this.rows<{ kind: LinkKind; target_id: string }>("SELECT kind, target_id FROM note_links WHERE path = ? ORDER BY kind, target_id", path).map((r) => ({ kind: r.kind, id: r.target_id }));
  }

  private todoLinksOf(id: number): Link[] {
    return this.rows<{ kind: LinkKind; target_id: string }>("SELECT kind, target_id FROM todo_links WHERE todo_id = ? ORDER BY kind, target_id", id).map((r) => ({ kind: r.kind, id: r.target_id }));
  }

  /** Notes and open or closed to-dos that point at a target. */
  private pointingAt(kind: string, id: string): { notes: string[]; todos: number[]; reminders: number[] } {
    return {
      reminders: this.rows<{ reminder_id: number }>("SELECT reminder_id FROM reminder_links WHERE kind = ? AND target_id = ? ORDER BY reminder_id", kind, id).map((r) => r.reminder_id),
      notes: this.rows<{ path: string }>("SELECT path FROM note_links WHERE kind = ? AND target_id = ? ORDER BY path", kind, id).map((r) => r.path),
      todos: this.rows<{ todo_id: number }>("SELECT todo_id FROM todo_links WHERE kind = ? AND target_id = ? ORDER BY todo_id", kind, id).map((r) => r.todo_id),
    };
  }

  // ----------------------------------------------------------------- notes

  saveNote(input: SaveNoteInput) {
    const path = normalizePath(input.path);
    const now = this.now();
    const existing = this.rows<NoteRow>("SELECT * FROM notes WHERE path = ?", path)[0];
    let content: string;

    if (input.old_text !== undefined) {
      if (!existing) throw new NotesError(`No note ${path} to edit.`);
      if (input.old_text === "") throw new NotesError("old_text cannot be empty.");
      const first = existing.content.indexOf(input.old_text);
      if (first === -1) throw new NotesError("old_text was not found in the note. Read the note first and copy the text exactly.");
      if (existing.content.indexOf(input.old_text, first + 1) !== -1) throw new NotesError("old_text appears more than once. Include more surrounding text so it is unique.");
      content = existing.content.slice(0, first) + (input.new_text ?? "") + existing.content.slice(first + input.old_text.length);
    } else if (input.content !== undefined) {
      content = input.append && existing ? `${existing.content.replace(/\n*$/, "")}\n\n${input.content}` : input.content;
    } else if (existing) {
      content = existing.content; // only links or pinned change
    } else {
      throw new NotesError("A new note needs content.");
    }
    if (content.length > MAX_NOTE_CHARS) throw new NotesError(`A note can be at most ${MAX_NOTE_CHARS} characters; split it into several notes.`);
    if (!existing && this.rows<{ n: number }>("SELECT COUNT(*) AS n FROM notes")[0]!.n >= MAX_NOTES) {
      throw new NotesError(`At most ${MAX_NOTES} notes. Delete or merge old ones first.`);
    }

    if (existing) {
      this.sql.exec("UPDATE notes SET content = ?, pinned = ?, updated_at = ? WHERE path = ?", content, +(input.pinned ?? Boolean(existing.pinned)), now, path);
    } else {
      this.sql.exec("INSERT INTO notes (path, content, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, ?)", path, content, +(input.pinned ?? false), now, now);
    }
    if (input.links) {
      const links = input.links.map(normalizeLink);
      if (links.some((l) => l.kind === "note" && l.id === path)) throw new NotesError("A note cannot link to itself.");
      this.sql.exec("DELETE FROM note_links WHERE path = ?", path);
      for (const link of links) this.sql.exec("INSERT OR IGNORE INTO note_links (path, kind, target_id) VALUES (?, ?, ?)", path, link.kind, link.id);
    }
    return { path, created: !existing, characters: content.length, pinned: input.pinned ?? Boolean(existing?.pinned), links: this.linksOf(path) };
  }

  readNote(rawPath: string) {
    const path = normalizePath(rawPath);
    const note = this.rows<NoteRow>("SELECT * FROM notes WHERE path = ?", path)[0];
    if (!note) throw new NotesError(`No note ${path}. Use list_notes to see what exists.`);
    const back = this.pointingAt("note", path);
    return { path, pinned: Boolean(note.pinned), links: this.linksOf(path), ...((back.notes.length || back.todos.length || back.reminders.length) && { linked_from: back }), created: iso(note.created_at), updated: iso(note.updated_at), content: note.content };
  }

  /** Lists notes (no filter lists them all), pinned first then most recently changed. */
  listNotes(options: { prefix?: string; query?: string; link?: Link; limit?: number } = {}) {
    const clauses: string[] = [];
    const bindings: unknown[] = [];
    if (options.prefix) {
      clauses.push("n.path LIKE ? ESCAPE '\\'");
      bindings.push(`${escapeLike(options.prefix.replace(/^\/+/, ""))}%`);
    }
    if (options.query) {
      clauses.push("(n.path LIKE ? ESCAPE '\\' OR n.content LIKE ? ESCAPE '\\')");
      const like = `%${escapeLike(options.query)}%`;
      bindings.push(like, like);
    }
    if (options.link) {
      options = { ...options, link: normalizeLink(options.link) };
      clauses.push("EXISTS (SELECT 1 FROM note_links l WHERE l.path = n.path AND l.kind = ? AND l.target_id = ?)");
      bindings.push(options.link!.kind, options.link!.id);
    }
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
    const rows = this.rows<NoteRow>(
      `SELECT n.* FROM notes n ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY n.pinned DESC, n.updated_at DESC LIMIT ?`,
      ...bindings,
      limit,
    );
    return rows.map((n) => ({
      path: n.path,
      ...(n.pinned && { pinned: true }),
      links: this.linksOf(n.path),
      updated: iso(n.updated_at),
      characters: n.content.length,
      preview: options.query ? snippet(n.content, options.query) : preview(n.content),
    }));
  }

  deleteNote(rawPath: string): boolean {
    const path = normalizePath(rawPath);
    const found = this.rows("SELECT path FROM notes WHERE path = ?", path).length > 0;
    this.sql.exec("DELETE FROM note_links WHERE path = ?", path);
    this.sql.exec("DELETE FROM notes WHERE path = ?", path);
    this.sql.exec("DELETE FROM note_links WHERE kind = 'note' AND target_id = ?", path);
    this.sql.exec("DELETE FROM todo_links WHERE kind = 'note' AND target_id = ?", path);
    this.sql.exec("DELETE FROM reminder_links WHERE kind = 'note' AND target_id = ?", path);
    return found;
  }

  /** Notes and to-dos linked to each of these servers, channels, DMs, users or messages, keyed "kind:id". */
  linkedItems(refs: Link[]): Record<string, { notes: string[]; todos: number[]; reminders: number[] }> {
    const out: Record<string, { notes: string[]; todos: number[]; reminders: number[] }> = {};
    for (const ref of refs.slice(0, 300)) {
      const found = this.pointingAt(ref.kind, ref.id);
      if (found.notes.length || found.todos.length || found.reminders.length) out[`${ref.kind}:${ref.id}`] = found;
    }
    return out;
  }

  // ----------------------------------------------------------------- todos

  addTodo(input: TodoInput) {
    const now = this.now();
    const text = input.text.trim();
    if (!text) throw new NotesError("A to-do needs text.");
    if (text.length > 1000) throw new NotesError("Keep a to-do under 1000 characters; put detail in a note and link it.");
    const due = parseDue(input.due);
    const links = (input.links ?? []).map(normalizeLink);
    if (this.rows<{ n: number }>("SELECT COUNT(*) AS n FROM todos WHERE status = 'open'")[0]!.n >= MAX_TODOS_OPEN) {
      throw new NotesError(`At most ${MAX_TODOS_OPEN} open to-dos. Finish or drop some first.`);
    }
    for (const old of this.rows<{ id: number }>("SELECT id FROM todos WHERE status != 'open' AND closed_at > 0 AND closed_at < ?", now - CLOSED_TODO_KEEP_S)) {
      this.sql.exec("DELETE FROM todo_links WHERE todo_id = ? OR (kind = 'todo' AND target_id = ?)", old.id, String(old.id));
      this.sql.exec("DELETE FROM note_links WHERE kind = 'todo' AND target_id = ?", String(old.id));
      this.sql.exec("DELETE FROM reminder_links WHERE kind = 'todo' AND target_id = ?", String(old.id));
      this.sql.exec("DELETE FROM todos WHERE id = ?", old.id);
    }
    this.sql.exec("INSERT INTO todos (text, due_at, created_at, updated_at) VALUES (?, ?, ?, ?)", text, due, now, now);
    const row = this.rows<TodoRow>("SELECT * FROM todos ORDER BY id DESC LIMIT 1")[0]!;
    this.setTodoLinks(row.id, links);
    return this.todo(row);
  }

  private setTodoLinks(id: number, links: Link[]): void {
    if (links.some((l) => l.kind === "todo" && l.id === String(id))) throw new NotesError("A to-do cannot link to itself.");
    this.sql.exec("DELETE FROM todo_links WHERE todo_id = ?", id);
    for (const link of links) this.sql.exec("INSERT OR IGNORE INTO todo_links (todo_id, kind, target_id) VALUES (?, ?, ?)", id, link.kind, link.id);
  }

  listTodos(options: { status?: "open" | "done" | "dropped" | "all"; link?: Link; overdue_only?: boolean; limit?: number } = {}) {
    const now = this.now();
    const clauses: string[] = [];
    const bindings: unknown[] = [];
    const status = options.status ?? "open";
    if (status !== "all") {
      clauses.push("status = ?");
      bindings.push(status);
    }
    if (options.link) {
      const link = normalizeLink(options.link);
      clauses.push("EXISTS (SELECT 1 FROM todo_links l WHERE l.todo_id = todos.id AND l.kind = ? AND l.target_id = ?)");
      bindings.push(link.kind, link.id);
    }
    if (options.overdue_only) {
      clauses.push("status = 'open' AND due_at > 0 AND due_at < ?");
      bindings.push(now);
    }
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 300);
    const rows = this.rows<TodoRow>(
      `SELECT * FROM todos ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY CASE WHEN due_at = 0 THEN 1 ELSE 0 END, due_at, id LIMIT ?`,
      ...bindings,
      limit,
    );
    return rows.map((r) => this.todo(r));
  }

  updateTodo(input: TodoUpdate) {
    const row = this.rows<TodoRow>("SELECT * FROM todos WHERE id = ?", input.id)[0];
    if (!row) throw new NotesError(`No to-do with id ${input.id}.`);
    const now = this.now();
    const status = input.status ?? row.status;
    const text = input.text === undefined ? row.text : input.text.trim();
    if (!text || text.length > 1000) throw new NotesError("A to-do needs text of at most 1000 characters.");
    const due = input.due === undefined ? row.due_at : input.due === null ? 0 : parseDue(input.due);
    const links = input.links?.map(normalizeLink);
    this.sql.exec(
      "UPDATE todos SET text = ?, status = ?, due_at = ?, updated_at = ?, closed_at = ? WHERE id = ?",
      text, status, due, now, status === "open" ? 0 : row.closed_at || now, row.id,
    );
    if (links) this.setTodoLinks(row.id, links);
    return this.todo(this.rows<TodoRow>("SELECT * FROM todos WHERE id = ?", row.id)[0]!);
  }

  /** One line for notifications: counts only. Null when there is nothing open. */
  todoSummary(): string | null {
    const now = this.now();
    const open = this.rows<{ n: number }>("SELECT COUNT(*) AS n FROM todos WHERE status = 'open'")[0]!.n;
    if (open === 0) return null;
    const overdue = this.rows<{ n: number }>("SELECT COUNT(*) AS n FROM todos WHERE status = 'open' AND due_at > 0 AND due_at < ?", now)[0]!.n;
    return `Open to-dos: ${open}${overdue ? ` (${overdue} overdue)` : ""}. See list_todos.`;
  }

  private todo(r: TodoRow) {
    const now = this.now();
    return {
      id: r.id,
      text: r.text,
      status: r.status,
      ...(r.due_at > 0 && { due: iso(r.due_at), ...(r.status === "open" && r.due_at < now && { overdue: true }) }),
      links: this.todoLinksOf(r.id),
      created: iso(r.created_at),
      ...(r.closed_at > 0 && { closed: iso(r.closed_at) }),
    };
  }
}

function parseDue(value: string | undefined): number {
  if (value === undefined) return 0;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new NotesError("due must be an ISO 8601 date or date-time, for example 2026-12-24 or 2026-12-24T18:00:00+01:00.");
  return Math.floor(ms / 1000);
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function preview(content: string): string {
  const line = content.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  return line.length > 120 ? `${line.slice(0, 120)}…` : line;
}

function snippet(content: string, query: string): string {
  const at = content.toLowerCase().indexOf(query.toLowerCase());
  if (at === -1) return preview(content);
  const start = Math.max(0, at - 50);
  const text = content.slice(start, at + query.length + 70).replace(/\s+/g, " ");
  return `${start > 0 ? "…" : ""}${text}${at + query.length + 70 < content.length ? "…" : ""}`;
}

function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}
