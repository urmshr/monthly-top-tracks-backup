# Monthly Top Tracks Backup

A Cloudflare Worker that runs on the 1st of each month and saves the previous month's top songs to private Spotify playlists. It fits in the Workers Free plan.

## Monthly behavior

The month below is the month being backed up.

- Regular months: creates a short-term (last ~4 weeks) playlist.
- June: creates short-term and medium-term (last ~6 months) playlists.
- December: creates short-term, medium-term, and long-term (last ~1 year) playlists.

The backup runs at 00:17 on the 1st (Asia/Tokyo by default), then at 12:17 on the 1st, 2nd and 3rd as retries. Playlists that already exist are skipped, so re-running is safe. An empty one, left by a run that failed halfway, is filled instead.

## Setup

Requires Spotify Premium, a Cloudflare account and Node.js 22.18 or later.

1. Create an app in the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard) with redirect URI `http://127.0.0.1:8888/callback`.
2. Create `.env`:

   ```sh
   SPOTIFY_CLIENT_ID=...
   SPOTIFY_CLIENT_SECRET=...

   # Optional: email the result of each backup.
   NOTIFY_FROM=backup@your-domain.example
   NOTIFY_TO=you@example.com
   ```

3. Deploy, then authorize with Spotify:

   ```sh
   npm install
   npx wrangler login
   npm run deploy
   npm run auth  # opens the browser and stores the credentials as Worker secrets
   ```

Email needs a domain on Cloudflare with [Email Service](https://developers.cloudflare.com/email-service/) set up, and `NOTIFY_TO` must be a verified destination address. Without it, check the Worker's logs and cron events in the Cloudflare dashboard.

### Renewing the authorization

Spotify refresh tokens expire after 180 days. Run `npm run auth` again before then. When it is due, a warning appears in the Worker's logs and, if email is set up, in the result email.

### Timezone

The default is `Asia/Tokyo`. To use another timezone, edit both `TIMEZONE` and `crons` in `wrangler.jsonc`. Crons are always UTC, and the first run must fall on the 1st in your timezone, or the wrong month is backed up. For example:

| `TIMEZONE` | `crons` | First run (local time) |
| --- | --- | --- |
| `Asia/Tokyo` | `17 15 L * *`, `17 3 1-3 * *` | 00:17 on the 1st (`L` is the last day of the month) |
| `UTC` | `17 0 1 * *`, `17 12 1-3 * *` | 00:17 on the 1st |
| `America/Los_Angeles` | `17 8 1 * *`, `17 20 1-3 * *` | 00:17 on the 1st (01:17 in summer) |

## Testing

`npm run typecheck` checks the types, and `npm test` runs against a mock of the Spotify API. To try the real API without touching your backups, deploy temporarily with a name prefix and a frequent cron:

```sh
npx wrangler deploy --triggers "*/5 * * * *" --var "PLAYLIST_PREFIX:[TEST] " --var TARGET_MONTH:2026-12
npx wrangler tail     # watch the runs
npm run deploy        # restore the normal schedule
```

To run a real backup outside the schedule, do the same without `PLAYLIST_PREFIX` and `TARGET_MONTH`.

## Disclaimer

- "Spotify" is a trademark or registered trademark of Spotify AB. This project is not affiliated with, endorsed by, or sponsored by Spotify AB.
- This tool is intended for each user to run on their own Spotify account.
- Compliance with Spotify's terms and policies is the user's responsibility.

## License

This software is licensed under the [MIT License](LICENSE).
