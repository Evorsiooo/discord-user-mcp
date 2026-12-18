import type { Link, SaveNoteInput, TodoInput, TodoUpdate } from "./store";

/** What the MCP tools need from the notes store; the Durable Object stub and NotesStore both fit. */
export interface NotesApi {
  saveNote(input: SaveNoteInput): unknown | Promise<unknown>;
  readNote(path: string): unknown | Promise<unknown>;
  listNotes(options?: { prefix?: string; query?: string; link?: Link; limit?: number }): unknown[] | Promise<unknown[]>;
  deleteNote(path: string): boolean | Promise<boolean>;
  linkedItems(refs: Link[]): Record<string, { notes: string[]; todos: number[]; reminders: number[] }> | Promise<Record<string, { notes: string[]; todos: number[]; reminders: number[] }>>;
  addTodo(input: TodoInput): unknown | Promise<unknown>;
  listTodos(options?: { status?: "open" | "done" | "dropped" | "all"; link?: Link; overdue_only?: boolean; limit?: number }): unknown[] | Promise<unknown[]>;
  updateTodo(input: TodoUpdate): unknown | Promise<unknown>;
}
