import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import worker, {
  type Env,
  playlistsFor,
  previousMonth,
  runBackup,
  tokenExpiryWarning,
} from "../src/index.ts";

const JAN_1 = new Date("2027-01-01T00:17:00Z");
const FEB_1 = new Date("2027-02-01T00:17:00Z");
const ENV: Env = {
  TIMEZONE: "UTC",
  EMAIL: { send: async () => assert.fail("unexpected email") },
  SPOTIFY_CLIENT_ID: "id",
  SPOTIFY_CLIENT_SECRET: "client-secret",
  SPOTIFY_REFRESH_TOKEN: "refresh-secret",
};

interface FakePlaylist {
  id: string;
  name: string;
  uris: string[];
  public?: boolean;
  description?: string;
}

interface FakeSpotify {
  playlists: FakePlaylist[];
  calls: string[];
  /** Extra fields for the token response. */
  token: object;
  /** How many top tracks there are. */
  tracks: number;
  /** May return a response to send instead of the normal one. */
  fail: (method: string, path: string, url: URL) => Response | undefined;
}

let spotify: FakeSpotify;
let logs: string[];

const noFailure = () => undefined;

function fakeSpotify(): FakeSpotify {
  const state: FakeSpotify = { playlists: [], calls: [], token: {}, tracks: 50, fail: noFailure };
  mock.method(globalThis, "fetch", async (input: string, init: { method: string; body: string }) => {
    const url = new URL(input);
    const path = url.pathname.replace("/v1", "");
    state.calls.push(`${init.method} ${path}`);
    const failure = state.fail(init.method, path, url);
    if (failure) return failure;

    if (path === "/api/token") return Response.json({ access_token: "access-secret", ...state.token });
    if (path === "/me/top/tracks") {
      const range = url.searchParams.get("time_range");
      return Response.json({
        items: Array.from({ length: state.tracks }, (_, i) => ({ uri: `spotify:track:${range}${i}` })),
      });
    }
    if (path === "/me/playlists" && init.method === "GET") {
      const offset = Number(url.searchParams.get("offset"));
      const items = state.playlists.slice(offset, offset + 50);
      const more = offset + 50 < state.playlists.length;
      return Response.json({
        items: items.map((p) => ({ id: p.id, name: p.name, items: { total: p.uris.length } })),
        next: more ? `https://api.spotify.com/v1/me/playlists?limit=50&offset=${offset + 50}` : null,
      });
    }
    if (path === "/me/playlists") {
      const playlist = { id: `id${state.playlists.length}`, uris: [], ...JSON.parse(init.body) };
      state.playlists.push(playlist);
      return Response.json({ id: playlist.id }, { status: 201 });
    }
    const playlist = state.playlists.find((p) => path === `/playlists/${p.id}/items`);
    assert.ok(playlist, `unexpected request: ${init.method} ${path}`);
    playlist.uris.push(...JSON.parse(init.body).uris);
    return Response.json({ snapshot_id: "s" }, { status: 201 });
  });
  return state;
}

const names = () => spotify.playlists.map((p) => p.name);
const error = (status: number, body = {}, headers = {}) => Response.json({ error: body }, { status, headers });

beforeEach(() => {
  spotify = fakeSpotify();
  logs = [];
  for (const level of ["log", "warn", "error"] as const) {
    mock.method(console, level, (...args: unknown[]) => logs.push(args.join(" ")));
  }
  // Don't really wait between retries.
  mock.method(globalThis, "setTimeout", (callback: () => void) => queueMicrotask(callback));
});

afterEach(() => mock.restoreAll());

test("the target month follows the configured timezone", () => {
  assert.deepEqual(previousMonth(JAN_1, "UTC"), { year: 2026, month: 12 });
  assert.deepEqual(previousMonth(JAN_1, "America/New_York"), { year: 2026, month: 11 });
  assert.deepEqual(previousMonth(new Date("2027-02-28T15:17:00Z"), "UTC"), { year: 2027, month: 1 });
  assert.deepEqual(previousMonth(new Date("2027-02-28T15:17:00Z"), "Asia/Tokyo"), { year: 2027, month: 2 });
});

test("June and December add playlists", () => {
  const summary = (month: number) => playlistsFor({ year: 2026, month }).map((p) => [p.timeRange, p.name]);
  assert.deepEqual(summary(1), [["short_term", "Top Tracks (202601)"]]);
  assert.deepEqual(summary(6), [
    ["short_term", "Top Tracks (202606)"],
    ["medium_term", "Top Tracks (202601-202606)"],
  ]);
  assert.deepEqual(summary(12), [
    ["short_term", "Top Tracks (202612)"],
    ["medium_term", "Top Tracks (202607-202612)"],
    ["long_term", "Top Tracks (2026)"],
  ]);
});

test("creates private playlists with the tracks in order", async () => {
  const result = await runBackup(ENV, JAN_1);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(names(), ["Top Tracks (202612)", "Top Tracks (202607-202612)", "Top Tracks (2026)"]);
  const [short, medium] = spotify.playlists;
  assert.ok(short && medium);
  assert.equal(short.public, false);
  assert.equal(short.description, "Automated backup of my top tracks from the last ~4 weeks for 202612");
  assert.equal(short.uris.length, 50);
  assert.equal(short.uris[0], "spotify:track:short_term0");
  assert.equal(medium.uris[49], "spotify:track:medium_term49");
});

test("a second run changes nothing", async () => {
  await runBackup(ENV, JAN_1);
  const before = structuredClone(spotify.playlists);
  const result = await runBackup(ENV, JAN_1);
  assert.deepEqual(result.created, []);
  assert.deepEqual(spotify.playlists, before);
});

test("finds existing playlists beyond the first page", async () => {
  spotify.playlists = Array.from({ length: 60 }, (_, i) => ({ id: `p${i}`, name: `Other ${i}`, uris: ["x"] }));
  spotify.playlists.push({ id: "old", name: "Top Tracks (202701)", uris: ["x"] });
  await runBackup(ENV, FEB_1);
  assert.equal(spotify.playlists.length, 61);
});

test("fills an empty playlist left by a failed run instead of skipping it", async () => {
  spotify.fail = (method, path) => (path.endsWith("/items") ? error(502) : undefined);
  const failed = await runBackup(ENV, FEB_1);
  assert.equal(failed.errors.length, 1);
  assert.equal(spotify.playlists[0]?.uris.length, 0);

  spotify.fail = noFailure;
  const retried = await runBackup(ENV, FEB_1);
  assert.deepEqual(retried.created, ["Top Tracks (202701): 50 tracks"]);
  assert.equal(spotify.playlists.length, 1);
  assert.equal(spotify.playlists[0]?.uris.length, 50);
});

test("an empty duplicate doesn't hide a finished playlist", async () => {
  for (const order of [[["x"], []], [[], ["x"]]]) {
    spotify.playlists = order.map((uris, i) => ({ id: `d${i}`, name: "Top Tracks (202701)", uris }));
    const result = await runBackup(ENV, FEB_1);
    assert.deepEqual(result.created, []);
  }
});

test("one failed time range doesn't stop the others", async () => {
  spotify.fail = (method, path, url) =>
    url.searchParams.get("time_range") === "short_term" ? error(400, { message: "bad" }) : undefined;
  const result = await runBackup(ENV, JAN_1);
  assert.deepEqual(result.errors, ["Top Tracks (202612): GET /me/top/tracks failed: 400 bad"]);
  assert.deepEqual(names(), ["Top Tracks (202607-202612)", "Top Tracks (2026)"]);
});

test("creates nothing when there are no top tracks", async () => {
  spotify.tracks = 0;
  const result = await runBackup(ENV, FEB_1);
  assert.deepEqual([result.created, result.errors, names()], [[], [], []]);
});

test("retries reads but not writes after a server error", async () => {
  const count = (call: string) => spotify.calls.filter((c) => c === call).length;
  spotify.fail = (method, path) =>
    path === "/me/top/tracks" && count("GET /me/top/tracks") < 3 ? error(503) : undefined;
  assert.deepEqual((await runBackup(ENV, FEB_1)).errors, []);

  spotify.playlists = [];
  spotify.calls = [];
  spotify.fail = (method, path) => (method === "POST" && path === "/me/playlists" ? error(503) : undefined);
  assert.equal((await runBackup(ENV, FEB_1)).errors.length, 1);
  assert.equal(count("POST /me/playlists"), 1);
});

test("waits out a rate limit but not a quota error", async () => {
  const count = () => spotify.calls.filter((c) => c === "GET /me/playlists").length;
  spotify.fail = (method, path) =>
    method === "GET" && path === "/me/playlists" && count() === 1 ? error(429, {}, { "Retry-After": "1" }) : undefined;
  assert.deepEqual((await runBackup(ENV, FEB_1)).errors, []);

  spotify.calls = [];
  spotify.fail = (method, path) =>
    path === "/me/playlists" ? error(429, { reason: "QUOTA_EXCEEDED" }, { "Retry-After": "1" }) : undefined;
  assert.deepEqual((await runBackup(ENV, FEB_1)).errors, ["GET /me/playlists failed: 429 QUOTA_EXCEEDED"]);
  assert.equal(count(), 1);
});

test("an expired refresh token is not retried and says what to do", async () => {
  spotify.fail = (method, path) =>
    path === "/api/token" ? Response.json({ error: "invalid_grant" }, { status: 400 }) : undefined;
  const result = await runBackup(ENV, FEB_1);
  assert.match(result.errors.join(), /npm run auth/);
  assert.equal(spotify.calls.length, 1);
});

test("warns before the refresh token expires", () => {
  const issued = "2026-12-25T00:00:00Z"; // expires 2027-06-23
  assert.equal(tokenExpiryWarning(issued, new Date("2027-05-01T00:00:00Z")), null);
  assert.match(tokenExpiryWarning(issued, new Date("2027-06-01T00:00:00Z")) ?? "", /2027-06-23/);
  assert.equal(tokenExpiryWarning(undefined, FEB_1), null);
});

test("never logs credentials or track data", async () => {
  spotify.token = { refresh_token: "rotated-secret" };
  const result = await runBackup(ENV, JAN_1);
  assert.equal(result.warnings.length, 1);
  assert.doesNotMatch(logs.join("\n"), /secret|spotify:track/);
});

test("emails results and failures, and fails the run on errors", async () => {
  const sent: EmailMessageBuilder[] = [];
  const env: Env = {
    ...ENV,
    NOTIFY_FROM: "a@example.com",
    NOTIFY_TO: "b@example.com",
    EMAIL: {
      send: async (message: EmailMessage | EmailMessageBuilder) => {
        assert.ok("subject" in message);
        sent.push(message);
        return { messageId: "m" };
      },
    },
  };
  const controller = { scheduledTime: FEB_1.getTime(), cron: "", noRetry() {} };
  await worker.scheduled(controller, env);
  await worker.scheduled(controller, env); // nothing new: no email
  assert.deepEqual(sent.map((m) => m.subject), ["Top Tracks backup 2027-01: done"]);

  spotify.fail = () => error(500);
  await assert.rejects(worker.scheduled(controller, env));
  assert.equal(sent[1]?.subject, "Top Tracks backup 2027-01: FAILED");
});

test("test runs can use another month and a name prefix", async () => {
  await runBackup({ ...ENV, TARGET_MONTH: "2026-06", PLAYLIST_PREFIX: "[TEST] " }, FEB_1);
  assert.deepEqual(names(), ["[TEST] Top Tracks (202606)", "[TEST] Top Tracks (202601-202606)"]);
});
