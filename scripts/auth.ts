// Authorize with Spotify in the browser, then store the result as Worker secrets.
// The refresh token is never printed or written to disk.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

const REDIRECT_URI = "http://127.0.0.1:8888/callback";
// playlist-read-private is needed to see the (private) backup playlists when skipping existing ones.
const SCOPE = "user-top-read playlist-modify-private playlist-read-private";

const SPOTIFY_CLIENT_ID = required("SPOTIFY_CLIENT_ID");
const SPOTIFY_CLIENT_SECRET = required("SPOTIFY_CLIENT_SECRET");
const { NOTIFY_FROM, NOTIFY_TO } = process.env;

const issuedAt = new Date().toISOString();
const refreshToken = await exchange(await authorize());
await storeSecrets({
  SPOTIFY_CLIENT_ID,
  SPOTIFY_CLIENT_SECRET,
  SPOTIFY_REFRESH_TOKEN: refreshToken,
  SPOTIFY_TOKEN_ISSUED_AT: issuedAt,
  ...(NOTIFY_FROM && NOTIFY_TO ? { NOTIFY_FROM, NOTIFY_TO } : {}),
});
console.log("Done. Run this again within 180 days to renew the refresh token.");

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Set ${name} in .env first.`);
    process.exit(1);
  }
  return value;
}

/** Open Spotify's consent page and return the authorization code. */
function authorize(): Promise<string> {
  const state = randomUUID();
  const url = new URL("https://accounts.spotify.com/authorize");
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: SPOTIFY_CLIENT_ID,
    scope: SCOPE,
    redirect_uri: REDIRECT_URI,
    state,
  }).toString();

  return new Promise((resolve, reject) => {
    const server = createServer((request, response) => {
      const { pathname, searchParams } = new URL(request.url ?? "/", REDIRECT_URI);
      if (pathname !== "/callback" || searchParams.get("state") !== state) {
        response.writeHead(404).end();
        return;
      }
      const code = searchParams.get("code");
      response.end(code ? "Authorized. You can close this tab." : "Authorization failed.");
      server.close();
      server.closeAllConnections();
      if (code) resolve(code);
      else reject(new Error(`Authorization failed: ${searchParams.get("error")}`));
    });
    server.on("error", reject);
    server.listen(8888, "127.0.0.1", () => {
      console.log(`Open this URL to authorize:\n\n${url}\n`);
      const openers: Partial<Record<NodeJS.Platform, string>> = { darwin: "open", linux: "xdg-open" };
      const opener = openers[process.platform];
      // The URL above still works if no browser can be opened.
      if (opener) spawn(opener, [url.href], { stdio: "ignore" }).on("error", () => {});
    });
  });
}

async function exchange(code: string): Promise<string> {
  const response = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: { Authorization: `Basic ${btoa(`${SPOTIFY_CLIENT_ID}:${SPOTIFY_CLIENT_SECRET}`)}` },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
    }),
  });
  const body = (await response.json()) as { refresh_token?: string; error?: string };
  if (!body.refresh_token) {
    throw new Error(`No refresh token returned: ${response.status} ${body.error ?? ""}`);
  }
  return body.refresh_token;
}

function storeSecrets(secrets: Record<string, string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("npx", ["wrangler", "secret", "bulk"], {
      stdio: ["pipe", "inherit", "inherit"],
      shell: process.platform === "win32",
    });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error("Storing the secrets failed.")),
    );
    child.stdin.end(JSON.stringify(secrets));
  });
}
