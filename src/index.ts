const API = "https://api.spotify.com/v1";
const TOKEN_URL = "https://accounts.spotify.com/api/token";
const MAX_ATTEMPTS = 3;
const MAX_WAIT_SECONDS = 60;
const DAY_MS = 24 * 60 * 60 * 1000;
// Spotify refresh tokens last 180 days from authorization; refreshing doesn't extend them.
const TOKEN_LIFETIME_DAYS = 180;
// Longer than a month, so the warning comes while at least one more run still works.
const TOKEN_WARNING_DAYS = 35;

export interface Env {
  TIMEZONE: string;
  EMAIL: SendEmail;
  // Secrets, stored by `npm run auth`.
  SPOTIFY_CLIENT_ID?: string;
  SPOTIFY_CLIENT_SECRET?: string;
  SPOTIFY_REFRESH_TOKEN?: string;
  SPOTIFY_TOKEN_ISSUED_AT?: string;
  NOTIFY_FROM?: string;
  NOTIFY_TO?: string;
  // Set only while testing. See the README.
  TARGET_MONTH?: string;
  PLAYLIST_PREFIX?: string;
}

interface Month {
  year: number;
  month: number;
}

interface Playlist {
  timeRange: "short_term" | "medium_term" | "long_term";
  name: string;
  description: string;
}

interface ExistingPlaylist {
  id: string;
  /** Track count. Undefined if Spotify didn't say, which is not the same as empty. */
  total: number | undefined;
}

interface Result {
  month: string;
  created: string[];
  warnings: string[];
  errors: string[];
}

// Only the parts of Spotify's responses that are used here.
interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  error?: string;
}
interface ErrorResponse {
  error?: { message?: string; reason?: string };
}
interface TopTracks {
  items: { uri: string }[];
}
interface PlaylistPage {
  items: ({ id: string; name: string; items?: { total: number } } | null)[];
  next: string | null;
}

export default {
  async scheduled(controller, env) {
    const result = await runBackup(env, new Date(controller.scheduledTime));
    await notify(env, result);
    // Mark the run as failed in Cloudflare too. The next cron retries it.
    if (result.errors.length) throw new Error(result.errors.join("\n"));
  },
} satisfies ExportedHandler<Env>;

/** Back up the month before `now`. Failures are collected in `errors`, not thrown. */
export async function runBackup(env: Env, now: Date): Promise<Result> {
  const result: Result = { month: "", created: [], warnings: [], errors: [] };
  try {
    const target = env.TARGET_MONTH
      ? parseMonth(env.TARGET_MONTH)
      : previousMonth(now, env.TIMEZONE);
    result.month = `${target.year}-${pad(target.month)}`;
    console.log(`Starting Monthly Top Tracks Backup for ${result.month}...`);

    const expiry = tokenExpiryWarning(env.SPOTIFY_TOKEN_ISSUED_AT, now);
    if (expiry) result.warnings.push(expiry);

    const { accessToken, rotated } = await refreshAccessToken(env);
    if (rotated) {
      result.warnings.push(
        "Spotify issued a new refresh token, so the stored one may stop working. Run `npm run auth`.",
      );
    }

    const existing = await getExistingPlaylists(accessToken);
    for (const playlist of playlistsFor(target)) {
      const name = `${env.PLAYLIST_PREFIX ?? ""}${playlist.name}`;
      try {
        const count = await backUp(accessToken, { ...playlist, name }, existing.get(name));
        if (count) result.created.push(`${name}: ${count} tracks`);
      } catch (error) {
        // Keep going: one failed time range shouldn't cost the others.
        result.errors.push(`${name}: ${messageOf(error)}`);
      }
    }
  } catch (error) {
    result.errors.push(messageOf(error));
  }
  for (const warning of result.warnings) console.warn(warning);
  for (const error of result.errors) console.error(error);
  return result;
}

/** Create one playlist. Returns the number of tracks added, or 0 if there was nothing to do. */
async function backUp(
  token: string,
  { name, timeRange, description }: Playlist,
  existing: ExistingPlaylist | undefined,
): Promise<number> {
  if (existing && existing.total !== 0) {
    console.log(`Playlist already exists: ${name}. Skipping...`);
    return 0;
  }

  const top = await spotify<TopTracks>(
    token,
    "GET",
    `/me/top/tracks?limit=50&time_range=${timeRange}`,
  );
  const uris = top.items.map((track) => track.uri);
  if (!uris.length) {
    console.log(`No tracks found for ${timeRange}. Skipping...`);
    return 0;
  }

  // An empty playlist means an earlier run failed between the two steps: fill it.
  const id =
    existing?.id ??
    (
      await spotify<{ id: string }>(token, "POST", "/me/playlists", {
        name,
        public: false,
        description,
      })
    ).id;
  await spotify(token, "POST", `/playlists/${id}/items`, { uris });
  console.log(`Successfully ${existing ? "filled" : "created"} playlist: ${name}`);
  return uris.length;
}

export function previousMonth(now: Date, timeZone: string): Month {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
  }).formatToParts(now);
  const get = (type: "year" | "month") => Number(parts.find((part) => part.type === type)?.value);
  const year = get("year");
  const month = get("month");
  return month === 1 ? { year: year - 1, month: 12 } : { year, month: month - 1 };
}

function parseMonth(value: string): Month {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(value);
  if (!match) throw new Error("TARGET_MONTH must look like 2026-12.");
  return { year: Number(match[1]), month: Number(match[2]) };
}

export function playlistsFor({ year, month }: Month): Playlist[] {
  const playlist = (timeRange: Playlist["timeRange"], label: string, date: string): Playlist => ({
    timeRange,
    name: `Top Tracks (${date})`,
    description: `Automated backup of my top tracks from the ${label} for ${date}`,
  });
  const playlists = [playlist("short_term", "last ~4 weeks", `${year}${pad(month)}`)];
  if (month === 6) {
    playlists.push(playlist("medium_term", "last ~6 months", `${year}01-${year}06`));
  }
  if (month === 12) {
    playlists.push(playlist("medium_term", "last ~6 months", `${year}07-${year}12`));
    playlists.push(playlist("long_term", "last ~1 year", `${year}`));
  }
  return playlists;
}

export function tokenExpiryWarning(issuedAt: string | undefined, now: Date): string | null {
  if (!issuedAt) return null;
  const expiresAt = Date.parse(issuedAt) + TOKEN_LIFETIME_DAYS * DAY_MS;
  if (!(expiresAt - now.getTime() < TOKEN_WARNING_DAYS * DAY_MS)) return null;
  const date = new Date(expiresAt).toISOString().slice(0, 10);
  return `The Spotify refresh token expires on ${date}. Run \`npm run auth\` before then.`;
}

async function refreshAccessToken(env: Env): Promise<{ accessToken: string; rotated: boolean }> {
  const id = env.SPOTIFY_CLIENT_ID;
  const secret = env.SPOTIFY_CLIENT_SECRET;
  const refreshToken = env.SPOTIFY_REFRESH_TOKEN;
  if (!id || !secret || !refreshToken) {
    throw new Error("Missing Spotify secrets. Run `npm run auth`.");
  }
  const response = await request(
    TOKEN_URL,
    {
      method: "POST",
      headers: { Authorization: `Basic ${btoa(`${id}:${secret}`)}` },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
    },
    { retryServerErrors: true },
  );
  const body = await response.json<TokenResponse>().catch((): TokenResponse => ({}));
  if (body.error === "invalid_grant") {
    throw new Error("The Spotify refresh token has expired or was revoked. Run `npm run auth`.");
  }
  if (!response.ok || !body.access_token) {
    throw new Error(`Failed to refresh the access token: ${response.status} ${body.error ?? ""}`);
  }
  return {
    accessToken: body.access_token,
    rotated: Boolean(body.refresh_token) && body.refresh_token !== refreshToken,
  };
}

/** Map of playlist name to id and track count, preferring one with tracks among duplicates. */
async function getExistingPlaylists(token: string): Promise<Map<string, ExistingPlaylist>> {
  const playlists = new Map<string, ExistingPlaylist>();
  let path: string | null = "/me/playlists?limit=50";
  while (path) {
    const page: PlaylistPage = await spotify<PlaylistPage>(token, "GET", path);
    for (const item of page.items) {
      if (!item) continue;
      const known = playlists.get(item.name);
      if (!known || known.total === 0) {
        playlists.set(item.name, { id: item.id, total: item.items?.total });
      }
    }
    path = page.next && page.next.replace(API, "");
  }
  return playlists;
}

async function spotify<T>(
  token: string,
  method: "GET" | "POST",
  path: string,
  body?: object,
): Promise<T> {
  const response = await request(
    `${API}${path}`,
    {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    },
    // A write that failed with a 5xx may still have happened, so repeating it could
    // duplicate it. The next cron checks what exists and finishes the job instead.
    { retryServerErrors: method === "GET" },
  );
  if (!response.ok) {
    const json = await response.json<ErrorResponse>().catch((): ErrorResponse => ({}));
    const reason = json.error?.reason ?? json.error?.message ?? "";
    throw new Error(`${method} ${path.split("?")[0]} failed: ${response.status} ${reason}`);
  }
  return response.json<T>();
}

async function request(
  url: string,
  init: RequestInit,
  { retryServerErrors }: { retryServerErrors: boolean },
): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    let response: Response | undefined;
    try {
      response = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
    } catch (error) {
      if (!retryServerErrors || attempt === MAX_ATTEMPTS) throw error;
    }
    let wait = 2 ** attempt;
    if (response) {
      const retryable = response.status === 429 || (retryServerErrors && response.status >= 500);
      if (!retryable || attempt === MAX_ATTEMPTS) return response;
      if (response.status === 429) {
        wait = Number(response.headers.get("Retry-After")) || wait;
        const body = await response
          .clone()
          .json<ErrorResponse>()
          .catch((): ErrorResponse => ({}));
        // Quota errors and long waits are left to the next cron.
        if (body.error?.reason === "QUOTA_EXCEEDED" || wait > MAX_WAIT_SECONDS) return response;
      }
      await response.body?.cancel();
    }
    await new Promise((resolve) => setTimeout(resolve, wait * 1000));
  }
}

/** Email the result, unless there is nothing to report or email isn't set up. */
async function notify(env: Env, { month, created, warnings, errors }: Result): Promise<void> {
  if (!env.NOTIFY_FROM || !env.NOTIFY_TO) return;
  if (!created.length && !errors.length) return;
  const status = errors.length ? "FAILED" : warnings.length ? "action needed" : "done";
  const section = (title: string, lines: string[]) =>
    lines.length ? [`${title}:`, ...lines.map((line) => `- ${line}`), ""] : [];
  await env.EMAIL.send({
    from: env.NOTIFY_FROM,
    to: env.NOTIFY_TO,
    subject: `Top Tracks backup ${month}: ${status}`,
    text: [
      ...section("Errors", errors),
      ...section("Warnings", warnings),
      ...section("Created", created),
    ].join("\n"),
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function pad(number: number): string {
  return String(number).padStart(2, "0");
}
