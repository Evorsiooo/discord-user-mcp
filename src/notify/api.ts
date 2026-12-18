import type { Link } from "../notes/store";
import type { BoostInput, ReminderInput, WatchInput } from "./core";

/** What the MCP tools need from the notifier; the Durable Object stub and NotifierCore both fit. */
export interface NotifierApi {
  status(): unknown | Promise<unknown>;
  addWatch(input: WatchInput): unknown | Promise<unknown>;
  boost(input: BoostInput): unknown | Promise<unknown>;
  clearBoost(id?: number, group?: string): void | Promise<void>;
  updateGroup(group: string, settings: Omit<WatchInput, "kind" | "id" | "group">): unknown | Promise<unknown>;
  removeGroup(group: string): number | Promise<number>;
  afterSend(channelId: string): number | Promise<number>;
  addReminder(input: ReminderInput): unknown | Promise<unknown>;
  listReminders(options?: { link?: Link }): unknown[] | Promise<unknown[]>;
  cancelReminder(id: number): boolean | Promise<boolean>;
  removeWatch(id: number): boolean | Promise<boolean>;
  snooze(minutes: number, id?: number, group?: string): number | Promise<number>;
  configure(options: { default_check_minutes?: number; daily_cap?: number; resume?: boolean }): unknown | Promise<unknown>;
  testFire(): string | Promise<string>;
}
