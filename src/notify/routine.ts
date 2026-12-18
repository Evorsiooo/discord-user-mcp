// Starts a Claude task by calling a routine's API trigger.

export const ROUTINE_HOST = "api.anthropic.com";

export interface RoutineEnv {
  ROUTINE_FIRE_URL?: string;
  ROUTINE_TOKEN?: string;
}

/** Returns null when the routine is not configured, and refuses any host but Anthropic's API. */
export function routineFire(env: RoutineEnv, fetchImpl: typeof fetch = fetch): ((text: string) => Promise<void>) | null {
  const { ROUTINE_FIRE_URL: raw, ROUTINE_TOKEN: token } = env;
  if (!raw || !token) return null;
  return async (text) => {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Error("ROUTINE_FIRE_URL is not a valid URL");
    }
    if (url.protocol !== "https:" || url.hostname !== ROUTINE_HOST || !/^\/v1\/claude_code\/routines\/[^/]+\/fire$/.test(url.pathname)) {
      throw new Error(`ROUTINE_FIRE_URL must look like https://${ROUTINE_HOST}/v1/claude_code/routines/<id>/fire`);
    }
    const response = await fetchImpl(url.toString(), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "experimental-cc-routine-2026-04-01",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: text.slice(0, 60_000) }),
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      // The status alone: the body is never logged or stored.
      throw new Error(`Routine endpoint answered HTTP ${response.status}${response.status === 401 ? " (token rejected)" : response.status === 400 ? " (routine paused or request refused)" : ""}`);
    }
  };
}
