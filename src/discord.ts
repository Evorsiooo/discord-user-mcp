// Minimal Discord REST client using plain fetch and a user token.

export const API_BASE = "https://discord.com/api/v10";
const USER_AGENT = "discord-user-mcp (https://github.com/evorsiooo/discord-user-mcp, 1.0.0)";
const MAX_RETRY_AFTER_SECONDS = 30;

export class DiscordError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: number,
  ) {
    super(message);
    this.name = "DiscordError";
  }
}

// Shapes below are trimmed to the fields this server reads.
export interface User {
  id: string;
  username: string;
  global_name?: string | null;
  bot?: boolean;
}

export interface Attachment {
  url: string;
  filename?: string;
  content_type?: string;
  size?: number;
}

export interface EmbedMedia {
  url?: string;
  proxy_url?: string;
}

export interface Embed {
  type?: string;
  url?: string;
  title?: string;
  description?: string;
  timestamp?: string;
  author?: { name?: string };
  footer?: { text?: string };
  fields?: { name?: string; value?: string }[];
  image?: EmbedMedia;
  thumbnail?: EmbedMedia;
}

export interface Component {
  type: number;
  custom_id?: string;
  style?: number;
  label?: string;
  url?: string;
  disabled?: boolean;
  emoji?: { name?: string | null };
  placeholder?: string;
  min_values?: number;
  max_values?: number;
  options?: { label: string; value: string; description?: string; default?: boolean }[];
  components?: Component[];
  accessory?: Component;
}

export interface Message {
  id: string;
  channel_id: string;
  type?: number;
  flags?: number;
  application_id?: string;
  webhook_id?: string;
  /** Present on some guild messages: the author's server profile. */
  member?: { nick?: string | null };
  mentions?: User[];
  mention_everyone?: boolean;
  referenced_message?: { author?: User } | null;
  components?: Component[];
  author: User;
  content: string;
  timestamp: string;
  edited_timestamp?: string | null;
  attachments?: Attachment[];
  embeds?: Embed[];
  message_reference?: { message_id?: string; channel_id?: string; type?: number };
  message_snapshots?: { message?: { content?: string; attachments?: Attachment[]; embeds?: Embed[] } }[];
}

export interface Member {
  nick?: string | null;
  roles?: string[];
  joined_at?: string;
  user?: User;
}

export interface Guild {
  id: string;
  name: string;
}

export interface Channel {
  id: string;
  type: number;
  name?: string | null;
  parent_id?: string | null;
  position?: number;
  last_message_id?: string | null;
  recipients?: User[];
  guild_id?: string;
  owner_id?: string;
  flags?: number;
  message_count?: number;
  available_tags?: { id: string; name: string }[];
  applied_tags?: string[];
  thread_metadata?: { archived?: boolean; locked?: boolean; create_timestamp?: string | null };
}

export interface ThreadSearchResult {
  threads: Channel[];
  firstMessages: Message[];
  hasMore: boolean;
  totalResults?: number;
}

export interface FetchedImage {
  bytes: Uint8Array;
  mimeType: string;
}

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** Hosts an image may be fetched from: Discord's own CDN and media proxy only. */
export function isDiscordMediaUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return false;
    return url.hostname === "cdn.discordapp.com" || url.hostname === "media.discordapp.net" || url.hostname.endsWith(".discordapp.net");
  } catch {
    return false;
  }
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface DiscordClientOptions {
  token: string;
  fetch?: Fetch;
  sleep?: (ms: number) => Promise<void>;
}

interface RequestOptions {
  query?: Record<string, string | number | undefined>;
  body?: unknown;
}

export class DiscordClient {
  private readonly token: string;
  private readonly fetchImpl: Fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: DiscordClientOptions) {
    this.token = options.token;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /**
   * One request, retried at most once and only after an HTTP 429 (Discord did
   * not process it, so a retry cannot double-post). Network failures are never
   * retried: for a write, Discord may already have applied it.
   */
  async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const url = new URL(API_BASE + path);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = {
      Authorization: this.token,
      "User-Agent": USER_AGENT,
    };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    const init: RequestInit = {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    };

    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await this.fetchImpl(url.toString(), init);
      } catch {
        const write = method !== "GET";
        throw new DiscordError(
          `Network error reaching Discord (${method} ${path}).` +
            (write
              ? " The request may or may not have gone through and was NOT retried. Check the channel before trying again."
              : " Try again in a moment."),
        );
      }

      if (response.status === 429) {
        const body = await readBody(response);
        const retryAfter = retryAfterSeconds(response, body.json);
        if (attempt === 0 && retryAfter !== undefined && retryAfter <= MAX_RETRY_AFTER_SECONDS) {
          await this.sleep(Math.ceil(retryAfter * 1000) + 100);
          continue;
        }
        const scope = isRecord(body.json) && body.json.global ? "global " : "";
        const wait = retryAfter !== undefined ? ` Retry after ${retryAfter.toFixed(1)}s.` : "";
        const edge = body.json === undefined ? ` Non-JSON response: ${snippet(body.text)}` : "";
        throw new DiscordError(`Rate limited by Discord (${scope}429) on ${method} ${path}.${wait}${edge}`, 429);
      }

      if (response.ok) {
        if (response.status === 204) return undefined as T;
        const body = await readBody(response);
        if (body.json === undefined) {
          throw new DiscordError(`Discord returned an unreadable response (HTTP ${response.status}) on ${method} ${path}.`, response.status);
        }
        return body.json as T;
      }

      throw errorFor(method, path, response.status, await readBody(response));
    }
  }

  async listGuilds(): Promise<Guild[]> {
    // Paginated by id; 200 is the page maximum. Five pages is far above any account's guild cap.
    const guilds: Guild[] = [];
    let after: string | undefined;
    for (let page = 0; page < 5; page++) {
      const batch = await this.request<Guild[]>("GET", "/users/@me/guilds", { query: { limit: 200, after } });
      guilds.push(...batch);
      if (batch.length < 200) break;
      after = batch[batch.length - 1]!.id;
    }
    return guilds;
  }

  listGuildChannels(guildId: string): Promise<Channel[]> {
    return this.request<Channel[]>("GET", `/guilds/${guildId}/channels`);
  }

  wait(ms: number): Promise<void> {
    return this.sleep(ms);
  }

  /**
   * Press a button or pick from a select menu on a bot's message. Discord
   * answers 204 and the bot responds on its own; whatever it posts publicly
   * can be read back afterwards. Private (ephemeral) replies and pop-up forms
   * go to the account's live gateway session, which this server does not hold.
   */
  async sendComponentInteraction(
    channel: Channel,
    message: Message,
    action: { componentType: number; customId: string; values?: string[] },
  ): Promise<void> {
    const session = crypto.getRandomValues(new Uint8Array(16));
    await this.request<void>("POST", "/interactions", {
      body: {
        type: 3,
        nonce: makeNonce(),
        ...(channel.guild_id && { guild_id: channel.guild_id }),
        channel_id: channel.id,
        message_id: message.id,
        message_flags: message.flags ?? 0,
        application_id: message.application_id ?? message.author.id,
        session_id: [...session].map((b) => b.toString(16).padStart(2, "0")).join(""),
        data: {
          component_type: action.componentType,
          custom_id: action.customId,
          ...(action.values && { values: action.values }),
        },
      },
    });
  }

  getChannel(channelId: string): Promise<Channel> {
    return this.request<Channel>("GET", `/channels/${channelId}`);
  }

  /**
   * Threads of a channel (forum posts, or threads started in a text channel),
   * most recently active first, active and archived together. This is the
   * search endpoint the official client uses. If Discord refuses it, fall
   * back to the guild's active threads plus the channel's archived list
   * (first page only).
   */
  async searchThreads(
    channel: Channel,
    options: { limit: number; offset: number; archivedOnly?: boolean },
  ): Promise<ThreadSearchResult> {
    try {
      const result = await this.request<{
        threads?: Channel[];
        first_messages?: Message[];
        has_more?: boolean;
        total_results?: number;
      }>("GET", `/channels/${channel.id}/threads/search`, {
        query: {
          sort_by: "last_message_time",
          sort_order: "desc",
          limit: options.limit,
          offset: options.offset,
          tag_setting: "match_some",
          archived: options.archivedOnly ? "true" : undefined,
        },
      });
      return {
        threads: result.threads ?? [],
        firstMessages: result.first_messages ?? [],
        hasMore: result.has_more ?? false,
        totalResults: result.total_results,
      };
    } catch (error) {
      if (!(error instanceof DiscordError) || ![401, 403, 404, 405].includes(error.status ?? 0) || !channel.guild_id) throw error;
      if (options.offset > 0) return { threads: [], firstMessages: [], hasMore: false };
      const found = new Map<string, Channel>();
      if (!options.archivedOnly) {
        const active = await this.request<{ threads?: Channel[] }>("GET", `/guilds/${channel.guild_id}/threads/active`);
        for (const t of active.threads ?? []) if (t.parent_id === channel.id) found.set(t.id, t);
      }
      const archived = await this.request<{ threads?: Channel[]; has_more?: boolean }>("GET", `/channels/${channel.id}/threads/archived/public`, {
        query: { limit: Math.min(options.limit, 100) },
      }).catch(() => ({ threads: [] as Channel[], has_more: false }));
      for (const t of archived.threads ?? []) found.set(t.id, t);
      const threads = [...found.values()].sort((a, b) => (BigInt(b.last_message_id ?? b.id) > BigInt(a.last_message_id ?? a.id) ? 1 : -1));
      return {
        threads: threads.slice(0, options.limit),
        firstMessages: [],
        hasMore: threads.length > options.limit || (archived.has_more ?? false),
      };
    }
  }

  /**
   * Download an image from Discord's CDN. Sent WITHOUT the account token, only
   * to Discord media hosts, and never through redirects.
   */
  async fetchImage(url: string, maxBytes: number): Promise<FetchedImage> {
    if (!isDiscordMediaUrl(url)) throw new DiscordError("Refused: only images hosted on Discord's CDN can be opened.");
    let response: Response;
    try {
      response = await this.fetchImpl(url, { method: "GET", redirect: "manual", headers: { "User-Agent": USER_AGENT } });
    } catch {
      throw new DiscordError("Network error downloading the image from Discord's CDN. Try again in a moment.");
    }
    if (!response.ok) {
      throw new DiscordError(
        response.status === 403 || response.status === 404
          ? `The image link is no longer valid (HTTP ${response.status}). Discord links expire; call get_message again for a fresh one.`
          : `Discord's CDN returned HTTP ${response.status} for the image.`,
        response.status,
      );
    }
    const mimeType = (response.headers.get("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (!IMAGE_TYPES.has(mimeType)) {
      throw new DiscordError(`That file is ${mimeType || "an unknown type"}, not a PNG, JPEG, GIF or WebP image, so it cannot be shown.`);
    }
    const declared = Number(response.headers.get("Content-Length"));
    if (Number.isFinite(declared) && declared > maxBytes) throw new ImageTooLarge(declared);
    const bytes = await readLimited(response, maxBytes);
    return { bytes, mimeType };
  }

  /**
   * A person's profile in one server (nickname, roles). Tries the member endpoint first, then the profile
   * endpoint the official client uses; null when neither can say (left the server, no access, unsupported).
   */
  async getMember(guildId: string, userId: string): Promise<Member | null> {
    for (const attempt of [
      () => this.request<Member>("GET", `/guilds/${guildId}/members/${userId}`),
      async () => (await this.request<{ guild_member?: Member }>("GET", `/users/${userId}/profile`, { query: { guild_id: guildId, with_mutual_guilds: "false" } })).guild_member ?? null,
    ]) {
      try {
        const member = await attempt();
        if (member) return member;
      } catch (error) {
        if (!(error instanceof DiscordError)) throw error;
      }
    }
    return null;
  }

  listRoles(guildId: string): Promise<{ id: string; name: string }[]> {
    return this.request<{ id: string; name: string }[]>("GET", `/guilds/${guildId}/roles`);
  }

  /** The account's own user, used to ignore its own messages when watching. */
  getSelf(): Promise<User> {
    return this.request<User>("GET", "/users/@me");
  }

  listDmChannels(): Promise<Channel[]> {
    return this.request<Channel[]>("GET", "/users/@me/channels");
  }

  listMessages(channelId: string, query: { limit: number; before?: string; after?: string; around?: string }): Promise<Message[]> {
    return this.request<Message[]>("GET", `/channels/${channelId}/messages`, { query });
  }

  /**
   * Fetch one message. Discord has historically restricted the single-message
   * endpoint to bots, so if it is refused, fall back to the history endpoint
   * with `around`, which is what the official client uses.
   */
  async getMessage(channelId: string, messageId: string): Promise<Message> {
    try {
      return await this.request<Message>("GET", `/channels/${channelId}/messages/${messageId}`);
    } catch (error) {
      if (!(error instanceof DiscordError) || (error.status !== 401 && error.status !== 403)) throw error;
      const around = await this.listMessages(channelId, { limit: 1, around: messageId });
      const found = around.find((m) => m.id === messageId);
      if (!found) throw new DiscordError(`Message ${messageId} not found in channel ${channelId}.`, 404, 10008);
      return found;
    }
  }

  sendMessage(channelId: string, content: string, replyTo?: string): Promise<Message> {
    return this.request<Message>("POST", `/channels/${channelId}/messages`, {
      body: {
        content,
        // With enforce_nonce, Discord returns the existing message instead of
        // creating a duplicate if this exact request ever lands twice.
        nonce: makeNonce(),
        enforce_nonce: true,
        ...(replyTo && {
          message_reference: { message_id: replyTo, channel_id: channelId, fail_if_not_exists: true },
        }),
      },
    });
  }

  editMessage(channelId: string, messageId: string, content: string): Promise<Message> {
    return this.request<Message>("PATCH", `/channels/${channelId}/messages/${messageId}`, { body: { content } });
  }

  deleteMessage(channelId: string, messageId: string): Promise<void> {
    return this.request<void>("DELETE", `/channels/${channelId}/messages/${messageId}`);
  }

  addReaction(channelId: string, messageId: string, encodedEmoji: string): Promise<void> {
    return this.request<void>("PUT", `/channels/${channelId}/messages/${messageId}/reactions/${encodedEmoji}/@me`);
  }
}

export class ImageTooLarge extends Error {
  constructor(readonly size: number) {
    super(`Image is ${size} bytes`);
  }
}

async function readLimited(response: Response, maxBytes: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(await response.arrayBuffer());
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      throw new ImageTooLarge(total);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

interface Body {
  text: string;
  json: unknown;
}

async function readBody(response: Response): Promise<Body> {
  let text = "";
  try {
    text = await response.text();
  } catch {
    return { text: "", json: undefined };
  }
  try {
    return { text, json: JSON.parse(text) };
  } catch {
    return { text, json: undefined };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function retryAfterSeconds(response: Response, json: unknown): number | undefined {
  if (isRecord(json) && typeof json.retry_after === "number") return json.retry_after;
  const header = Number(response.headers.get("Retry-After"));
  return Number.isFinite(header) && header > 0 ? header : undefined;
}

function snippet(text: string, max = 300): string {
  const plain = text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  return plain.length > max ? `${plain.slice(0, max)}…` : plain || "(empty body)";
}

function errorFor(method: string, path: string, status: number, body: Body): DiscordError {
  const where = `${method} ${path}`;
  const json = isRecord(body.json) ? body.json : undefined;
  if (!json) {
    return new DiscordError(
      `Discord returned HTTP ${status} with a non-JSON body on ${where}. This usually means the request was blocked before reaching the API. Body: ${snippet(body.text)}`,
      status,
    );
  }
  if ("captcha_key" in json || "captcha_sitekey" in json) {
    return new DiscordError(
      `Discord demanded a captcha on ${where} (HTTP ${status}). This server cannot and will not solve captchas. Stop and check the account in the Discord app.`,
      status,
    );
  }
  const code = typeof json.code === "number" ? json.code : undefined;
  const message = typeof json.message === "string" ? json.message : "no message";
  const detail = `Discord code ${code ?? "?"}: ${message}`;
  const fieldErrors = json.errors ? ` Field errors: ${snippet(JSON.stringify(json.errors), 400)}` : "";
  switch (status) {
    case 400:
      return new DiscordError(`Discord rejected the request on ${where} (400, ${detail}).${fieldErrors}`, status, code);
    case 401:
      return new DiscordError(
        `Discord rejected the token on ${where} (401, ${detail}). Either DISCORD_USER_TOKEN is wrong or expired, or Discord is refusing this request.`,
        status,
        code,
      );
    case 403:
      return new DiscordError(`No access on ${where} (403, ${detail}).`, status, code);
    case 404:
      return new DiscordError(`Not found on ${where} (404, ${detail}). Check the ids.`, status, code);
    default:
      return new DiscordError(`Discord error on ${where} (HTTP ${status}, ${detail}).${fieldErrors}`, status, code);
  }
}

const DISCORD_EPOCH = 1420070400000n;

/** A snowflake-shaped nonce for the current time, as Discord's own client sends. */
function makeNonce(): string {
  const random = BigInt(crypto.getRandomValues(new Uint32Array(1))[0]! & 0x3fffff);
  return (((BigInt(Date.now()) - DISCORD_EPOCH) << 22n) | random).toString();
}
