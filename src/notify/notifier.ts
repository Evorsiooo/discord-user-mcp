import { DurableObject } from "cloudflare:workers";
import { DiscordClient } from "../discord";
import { NotifierCore, type BoostInput, type ReminderInput, type SqlLike, type WatchInput } from "./core";
import { NotesStore, type Link, type SaveNoteInput, type TodoInput, type TodoUpdate } from "../notes/store";
import { routineFire, type RoutineEnv } from "./routine";

interface NotifierEnv extends RoutineEnv {
  DISCORD_USER_TOKEN: string;
}

/** One instance ("main") keeps the watch list in its own SQLite and runs every cron tick. */
export class Notifier extends DurableObject<NotifierEnv> {
  private readonly core: NotifierCore;
  private readonly notes: NotesStore;

  constructor(ctx: DurableObjectState, env: NotifierEnv) {
    super(ctx, env);
    const sql = ctx.storage.sql as unknown as SqlLike;
    this.notes = new NotesStore(sql);
    this.core = new NotifierCore(sql, {
      discord: new DiscordClient({ token: env.DISCORD_USER_TOKEN }),
      fire: routineFire(env),
      summary: () => this.notes.todoSummary(),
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
  clearBoost(id?: number, group?: string) {
    return this.core.clearBoost(id, group);
  }
  updateGroup(group: string, settings: Omit<WatchInput, "kind" | "id" | "group">) {
    return this.core.updateGroup(group, settings);
  }
  removeGroup(group: string) {
    return this.core.removeGroup(group);
  }
  afterSend(channelId: string) {
    return this.core.afterSend(channelId);
  }
  addReminder(input: ReminderInput) {
    return this.core.addReminder(input);
  }
  listReminders(options?: { link?: Link }) {
    return this.core.listReminders(options);
  }
  cancelReminder(id: number) {
    return this.core.cancelReminder(id);
  }
  removeWatch(id: number) {
    return this.core.removeWatch(id);
  }
  snooze(minutes: number, id?: number, group?: string) {
    return this.core.snooze(minutes, id, group);
  }
  configure(options: { default_check_minutes?: number; daily_cap?: number; resume?: boolean }) {
    return this.core.configure(options);
  }
  testFire() {
    return this.core.testFire();
  }

  // Notes and to-dos (same Durable Object, same database).
  saveNote(input: SaveNoteInput) {
    return this.notes.saveNote(input);
  }
  readNote(path: string) {
    return this.notes.readNote(path);
  }
  listNotes(options?: { prefix?: string; query?: string; link?: Link; limit?: number }) {
    return this.notes.listNotes(options);
  }
  deleteNote(path: string) {
    return this.notes.deleteNote(path);
  }
  linkedItems(refs: Link[]) {
    return this.notes.linkedItems(refs);
  }
  addTodo(input: TodoInput) {
    return this.notes.addTodo(input);
  }
  listTodos(options?: { status?: "open" | "done" | "dropped" | "all"; link?: Link; overdue_only?: boolean; limit?: number }) {
    return this.notes.listTodos(options);
  }
  updateTodo(input: TodoUpdate) {
    return this.notes.updateTodo(input);
  }
}
