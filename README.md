# Edge URL Shortener and Analytics

Shorten links with custom slugs, QR codes, and click analytics by country and device. Runs on Cloudflare Workers and D1. Live at https://go.avenash-kumar.com

No signup is needed to use the live site. The code is open for review and for learning how a Worker plus D1 app is built.

## Features

- Create a short link with a custom slug, optional expiry, and optional click limit
- QR code for every short link, generated in the browser
- Redirects at the edge, with click tracking for country, device, browser, and referrer
- Dashboard with total clicks, top links, and 7, 14, and 30 day charts
- Search and filter links, copy, pause and resume, and per link analytics
- Limit of 100 links per visitor, not per service. The Worker sets a first-party `visitor_id` cookie (a random id, HttpOnly, one year, used only to count that visitor's links) and counts only links created with that id. Links created before visitor ids existed do not count toward anyone's limit. Deleting one of your links frees a slot.
- Analytics breakdowns per link: country, device, browser, operating system, browser version, device model, bot or human, city, region, timezone, network (ASN), edge location, TLS version, hour of day (UTC), day of week, referrer domain, and first and last click. All shown as aggregated counts, never individual click rows. City, region, timezone, network, edge location, and TLS version come from Cloudflare and are stored per click; older clicks recorded before this change show as Unknown for those fields.
- Pause, expiry, and click limit checks on every redirect
- A preview page at `/:slug+`, so anyone can see where a link goes before following it. It records no click and shows no analytics, not even a click count.

## Who can do what

There are no accounts, so the `visitor_id` cookie is the only proof of ownership, and the Worker treats it like a password. It is HttpOnly, it never appears in an API response, and every endpoint that reads or changes a link puts `AND visitor_id = ?` in the SQL itself rather than checking afterwards.

- Knowing a slug is not owning it. Slugs end up on QR codes and in chats, so pausing, deleting, analytics, and lookup all require the cookie of the browser that created the link. Someone else's link, a link made before visitor ids existed, and a link that does not exist all get the same 404, so the response never reveals which one it was.
- Links created before visitor ids existed have no owner. They still redirect for everyone and they still have a preview page, but nobody can pause, delete, or measure them through the API. That is a deliberate trade: there is no honest way to prove who made them.
- Clearing cookies has the same effect as losing the account. Your links keep working, but this browser cannot manage them any more. The homepage says so plainly.
- API clients work the same way, so keep the cookie if you want to manage what you create: `curl -c jar -b jar ...`. A per-link owner token would be nicer for scripts, but it needs a new column, and the deploy workflow does not apply migrations, so it is not something to slip in quietly.
- The one existence leak left is the 409 for a taken slug. A shortener has to tell you a custom slug is unavailable. What it does not hand over is the destination's owner, the analytics, or any control.

## Abuse controls

A public shortener is an open redirect on your own domain, so the safeguards matter more than the features.

- Creation is rate limited per IP, 40 a minute and 250 an hour, using the same in-memory sliding window as the HTTP Inspector. Per IP rather than per cookie, because a script can drop the cookie and get a fresh visitor id on every request. Only `cf-connecting-ip` is trusted, since `x-forwarded-for` is whatever the client says it is. Honest limit: the counters live in the isolate, so they reset on restart and each isolate keeps its own. This is a brake, not a hard quota.
- Destinations must be http or https with no username or password in the URL, since `https://trusted.example@evil.example/` reads as one host and goes to another. Private, local, and localhost addresses are refused, including odd spellings like `0x7f000001`, which the URL parser normalizes to `127.0.0.1` before the check. Links back to this shortener are refused, trailing dot included, and so are chains through other generic shorteners like bit.ly and tinyurl.com. First-party short domains such as youtu.be still work.
- The Worker never fetches the destination, the visitor's browser does, so there is no DNS lookup here. A public name that resolves privately can flip after any check we made, so the literal host is the part worth checking. This is also not a reputation check: Safe Browsing or a blocklist at creation time is the next step, and it needs an API key.
- Destinations are checked again on the way out, not only at creation. A link made before these rules existed, pointing at a private address or another shortener, stops redirecting instead of being grandfathered in.
- Redirects and preview pages send `X-Robots-Tag: noindex, nofollow` and `Cache-Control: no-store`. The first keeps short links out of search results, which is most of what SEO laundering wants. The second means pausing a link takes effect at once.
- Found a link that should not be here? Open an issue on GitHub and it will be removed. A private abuse address would be better than a public issue, and that is worth setting up before promoting the tool.

## Tech

- Cloudflare Workers, TypeScript, and D1 (SQLite at the edge)
- Static frontend in `public/`, no build step for the UI
- GitHub Actions plus Wrangler for deploy on merge to main

## Local setup

```bash
npm install
npx wrangler d1 create edge-url-shortener
# Copy the database_id from the output into wrangler.toml
npx wrangler d1 migrations apply edge-url-shortener --local
npm run dev
```

Open http://localhost:8787

## Deploy

1. Create the D1 database once, in production:
```bash
npx wrangler d1 migrations apply edge-url-shortener --remote
```
2. In Cloudflare, add the custom domain `go.avenash-kumar.com` to the Worker, or use the route in `wrangler.toml`.
3. In GitHub, add these repo secrets:
   - `CLOUDFLARE_API_TOKEN`, a token with Edit Cloudflare Workers permission for this account
   - `CLOUDFLARE_ACCOUNT_ID`, from the Cloudflare dashboard
4. Push to `main`. The workflow in `.github/workflows/deploy.yml` runs `wrangler deploy`.

Do not paste tokens or account IDs in chat. Add them only in GitHub Secrets.

## API

- `POST /api/links` with `{ url, slug, expiresAt, maxClicks }`
- `POST /api/links/lookup` with `{ slugs: [] }`, returns only the requested links that this visitor owns. There is no endpoint that lists every link, and knowing a slug is not enough to read it. The frontend stores the slugs you create in your browser's localStorage and looks those up.
- `GET /api/stats` returns your totals: totalLinks, totalClicks, activeLinks. Without a cookie it returns zeros. It used to hand out service-wide counts, which nobody needed.
- `GET /api/links/:slug/stats?days=7`, owner only, aggregated counts
- `PATCH /api/links/:slug` with `{ paused }`, owner only
- `DELETE /api/links/:slug`, owner only
- `GET /:slug` redirects to the long URL and records a click
- `GET /:slug+` shows where the link goes, without recording anything

Everything owner-only answers 404 when the cookie does not match, including when there is no cookie at all.

## Design

The UI uses an improvised palette inspired by a clean premium style, not a copy of any other brand. Hero: deep midnight #0B1526 to indigo #3730A3. Primary: electric indigo #4F46E5. Accent: teal #2DD4BF. Headings: ink #0F172A. Font: Manrope.

## Tests

`npm test` runs the Worker against a real SQLite database with the real migrations applied. D1 is SQLite underneath, so the ownership clauses, the changed-row counts, and the NULL `visitor_id` behaviour get exercised for real instead of against a fake that could agree with a bug. That is how the delete order was caught: clicks reference links, so deleting a link that still has clicks fails the foreign key, and the fix scopes the click delete with an `EXISTS` check on ownership. The suite covers a second visitor trying every endpoint, pre-cookie links, the rate limits, the destination table, noindex, and the preview page. It needs Node 22.5 or newer for `node:sqlite`.

## E2E tests

Playwright tests in `e2e/` run against the live site by default (`https://go.avenash-kumar.com`, override with `E2E_BASE_URL`):

```bash
npm ci
npx playwright install chromium
npm run test:e2e
```

They cover health, homepage and theme toggle, creating, redirecting and deleting a link (the test deletes its own link, so it does not count toward the 100 link limit), invalid URLs, duplicate slugs, the links list total, a second visitor being refused everywhere, and the preview page. Note that the workflow points at the live site even on a pull request, so tests for new behaviour cannot pass in PR CI until the change is deployed. Running them against a local Worker would fix that and let the rate limits get tighter at the same time. The `E2E tests` workflow in `.github/workflows/e2e.yml` runs them on every push to main and on pull requests.
