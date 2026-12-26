import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
type Fields = Record<string, string>;
async function post(request: typeof fetch, path: string, fields: Fields, signal?: AbortSignal) {
  const response = await request("https://github.com/login/" + path, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: Object.entries(fields)
      .map(([k, v]) => k + "=" + encodeURIComponent(v))
      .join("&"),
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw new Error("GitHub sign-in failed");
  const data: unknown = await response.json();
  if (!data || typeof data !== "object") throw new Error("Invalid GitHub response");
  return data as Record<string, unknown>;
}
function credentials(clientId: string, data: Record<string, unknown>) {
  const { access_token, refresh_token, expires_in } = data;
  if (
    typeof access_token !== "string" ||
    !access_token ||
    typeof refresh_token !== "string" ||
    !refresh_token ||
    typeof expires_in !== "number" ||
    expires_in <= 0
  )
    throw new Error("Sign in to GitHub again");
  return {
    githubActionToken: access_token,
    githubOAuth: {
      clientId,
      refreshToken: refresh_token,
      expiresAt: Effect.runSync(Clock.currentTimeMillis) + expires_in * 1000,
    },
  };
}
export async function renewGitHub(
  request: typeof fetch,
  clientId: string,
  refreshToken: string,
  signal: AbortSignal,
) {
  return credentials(
    clientId,
    await post(
      request,
      "oauth/access_token",
      { client_id: clientId, grant_type: "refresh_token", refresh_token: refreshToken },
      signal,
    ),
  );
}
export async function authorizeGitHub(
  request: typeof fetch,
  clientId: string,
  show: (code: string) => void,
  signal: AbortSignal,
) {
  const { device_code, user_code, expires_in, interval } = await post(
    request,
    "device/code",
    { client_id: clientId, scope: "repo read:org workflow offline_access" },
    signal,
  );
  if (
    typeof device_code !== "string" ||
    typeof user_code !== "string" ||
    typeof expires_in !== "number"
  )
    throw new Error("Check GitHub OAuth client ID");
  const deadline = Effect.runSync(Clock.currentTimeMillis) + expires_in * 1000;
  let delay = typeof interval === "number" ? Math.max(1, interval) : 5;
  if (!signal.aborted) show(user_code);
  while (!signal.aborted) {
    await Effect.runPromise(Effect.sleep(`${delay} seconds`), { signal });
    if (signal.aborted || Effect.runSync(Clock.currentTimeMillis) >= deadline) break;
    const data = await post(
      request,
      "oauth/access_token",
      {
        client_id: clientId,
        device_code,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      },
      signal,
    );
    if (data.error === "slow_down") delay += 5;
    else if (data.error !== "authorization_pending") return credentials(clientId, data);
  }
  throw new Error("GitHub sign-in ended");
}
