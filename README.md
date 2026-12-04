# StoryTune relay

Serves YouTube Music audio from a **Render** address, for the Insta story composer.

## Why

YouTube's playback CDN refuses Cloudflare egress addresses: the worker gets
403, or the connection is dropped outright. The media url is also signed for
the address that resolved it, so it has to be resolved *and* fetched from the
same place. A Render instance is such a place, so the bytes come from here
while the Cloudflare Worker keeps doing search and metadata.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | Liveness and the last resolver verdict. |
| GET | `/audio/{videoId}` | The audio, with HTTP Range support and open CORS. |
| GET | `/resolve/{videoId}` | Debug: the resolved url and the client that answered. |

`GET /audio/:id` accepts a `Range` header and passes it through to the CDN,
so the app can seek and trim a clip.

## Run it

```bash
npm start
# PORT defaults to 10000
```

Optional secret: `YT_COOKIE` - a signed-in YouTube cookie. It lifts the bot
check on the player endpoint and the playback block on the CDN.

Without it, the player endpoint answers this service with *"Sign in to confirm
you're not a bot"* - Render's egress range is watched, and an anonymous
session cookie is not enough. A **signed-in** cookie (one that contains
`SID`, `SSID`, `SAPISID`, `APISID`) is:

1. open YouTube in a browser, signed in
2. devtools -> Application -> Cookies -> `https://www.youtube.com`
3. copy `SID`, `SSID`, `SAPISID`, `APISID`, `HSID`, `SSID`, `VISITOR_INFO1_LIVE`
4. build the header:
   `SID=<sid>; SSID=<ssid>; SAPISID=<sapisid>; APISID=<apisid>; HSID=<hsid>; VISITOR_INFO1_LIVE=<v>`
5. set it as `YT_COOKIE` in Render (Environment) and on the worker:
   `npx wrangler secret put YT_COOKIE`

Keep it out of git. Anyone holding it can act as that YouTube account.

## Deploy

Create a Render **web service** (Node, free plan) from this repo with
`npm start` as the start command and `/health` as the health check path.
