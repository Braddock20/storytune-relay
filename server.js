/**
 * StoryTune relay - serves YouTube Music audio from a Render (non-Cloudflare)
 * address.
 *
 * Why this exists: YouTube's playback CDN refuses Cloudflare egress addresses
 * (403, or the connection is dropped). The url is signed for the address that
 * resolved it, so it has to be resolved AND fetched from the same place. A
 * Render instance is such a place.
 *
 *   GET /health              liveness + what the resolver managed last
 *   GET /audio/{videoId}     the audio, with HTTP Range support
 *   GET /resolve/{videoId}   debug: the resolved url and its parameters
 *
 * No dependencies. Node 20+.
 */
import { createServer } from "node:http";
import { Readable } from "node:stream";

const PORT = Number(process.env.PORT || 10000);
const IT_KEY = {
  music: "AIzaSyC9XL3ZjWddXya6X74dJoCTL-WEYFDNX30",
  web: "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8"
};
// The bot check looks at the User-Agent/TLS pair, not at the client name in
// the body: this desktop UA is answered where the Android app UA is not.
const PLAY_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const CLIENTS = [
  {
    name: "ANDROID",
    host: "www.youtube.com",
    key: IT_KEY.web,
    clientName: "ANDROID",
    clientVersion: "20.10.38",
    cnum: "3",
    context: { androidSdkVersion: 35 }
  },
  {
    name: "IOS",
    host: "www.youtube.com",
    key: IT_KEY.web,
    clientName: "IOS",
    clientVersion: "20.10.4",
    cnum: "5",
    context: {
      deviceMake: "Apple",
      deviceModel: "iPhone16,2",
      osName: "iPhone",
      osVersion: "18.3.1.22D72"
    }
  }
];

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range, Content-Type",
  "Access-Control-Expose-Headers":
    "Content-Length, Content-Range, Accept-Ranges, X-Audio-Total, X-Audio-Bitrate, X-Audio-Quality, X-Resolver-Client, X-Audio-Truncated",
  "Access-Control-Max-Age": "86400"
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const state = { lastResolve: null, lastError: null, startedAt: new Date().toISOString() };

/** Pick the best audio format with a plain (not ciphered) url. */
function pickBestFormat(formats) {
  const audio = (formats || []).filter(
    (f) => typeof f?.mimeType === "string" && f.mimeType.startsWith("audio/") && f.url
  );
  if (!audio.length) return null;
  const mp4 = audio.filter((f) => f.mimeType.includes("mp4"));
  const pool = mp4.length ? mp4 : audio;
  pool.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
  return pool[0];
}

/**
 * Resolve a video id to a signed audio url.
 * Returns { ok: true, url, ... } or { ok: false, code, reason }.
 */
async function resolve(videoId, opts = {}) {
  const attempts = [];
  const order = opts.only ? CLIENTS.filter((c) => c.name === opts.only) : [];
  const list = order.length ? order : [...CLIENTS, ...CLIENTS];

  for (let i = 0; i < list.length; i += 1) {
    const c = list[i];
    const body = {
      context: {
        client: {
          clientName: c.clientName,
          clientVersion: c.clientVersion,
          hl: "en",
          gl: "US",
          ...c.context
        }
      },
      videoId,
      contentCheckOk: true,
      racyCheckOk: true
    };
    const headers = {
      "Content-Type": "application/json",
      "User-Agent": PLAY_UA,
      "X-Goog-Api-Format-Version": "2",
      "X-YouTube-Client-Name": c.cnum,
      "X-YouTube-Client-Version": c.clientVersion,
      Origin: "https://" + c.host,
      Referer: "https://" + c.host + "/"
    };
    if (process.env.YT_COOKIE) headers.Cookie = process.env.YT_COOKIE;

    try {
      const res = await fetch("https://" + c.host + "/youtubei/v1/player?key=" + c.key, {
        method: "POST",
        headers,
        body: JSON.stringify(body)
      });
      const payload = await res.json();
      const ps = payload?.playabilityStatus || {};
      const best = pickBestFormat(payload?.streamingData?.adaptiveFormats);
      attempts.push({
        client: c.name,
        status: ps.status || "UNKNOWN",
        reason: String(ps.reason || "").slice(0, 90),
        directUrl: Boolean(best)
      });
      if (best) {
        const resolved = {
          ok: true,
          client: c.name,
          url: best.url,
          mimeType: best.mimeType,
          bitrate: best.bitrate || null,
          quality: best.audioQuality || null,
          contentLength: best.contentLength ? Number(best.contentLength) : null,
          approxDurationMs:
            payload?.videoDetails?.lengthSeconds != null
              ? payload.videoDetails.lengthSeconds * 1000
              : best.approxDurationMs || null,
          attempts
        };
        state.lastResolve = { at: new Date().toISOString(), videoId, client: c.name, ok: true };
        state.lastError = null;
        return resolved;
      }
    } catch (err) {
      attempts.push({ client: c.name, status: "ERROR", reason: String(err.message || err).slice(0, 90) });
    }
    if (i + 1 < list.length) await sleep(400 * Math.pow(2, Math.floor(i / 2)));
  }

  const blocked = attempts.some((a) => /bot|sign in/i.test(a.reason || ""));
  const verdict = {
    ok: false,
    code: blocked ? "BOT_CHECK" : "NO_AUDIO",
    reason: attempts.length ? attempts[attempts.length - 1].reason : "no client answered",
    attempts
  };
  state.lastResolve = { at: new Date().toISOString(), videoId, ok: false };
  state.lastError = verdict.code;
  return verdict;
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...CORS,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload)
  });
  res.end(payload);
}

/** Pull the bytes for a track, with the client's Range header passed through. */
async function serveAudio(req, res, videoId) {
  let resolved = await resolve(videoId);
  if (!resolved.ok) {
    return sendJson(res, 503, { ok: false, error: { code: resolved.code, message: resolved.reason } });
  }

  let upstream = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const headers = {
      "User-Agent": PLAY_UA,
      Accept: "*/*",
      Origin: "https://music.youtube.com",
      Referer: "https://music.youtube.com/"
    };
    const range = req.headers.range;
    if (range) headers.Range = range;
    if (process.env.YT_COOKIE) headers.Cookie = process.env.YT_COOKIE;

    try {
      upstream = await fetch(resolved.url, { headers });
    } catch (err) {
      upstream = { ok: false, status: 0, networkError: String(err.message || err).slice(0, 90) };
    }

    if (upstream.ok) break;
    const status = upstream.status || 0;
    if (status !== 403 && status !== 410 && status !== 0) break;

    // The signed url goes stale: resolve again for a fresh signature.
    const fresh = await resolve(videoId, { only: attempt === 1 ? "IOS" : "ANDROID" });
    if (!fresh.ok) break;
    resolved = fresh;
    await sleep(250 * attempt);
  }

  if (!upstream || !upstream.ok) {
    const status = upstream?.status || 0;
    return sendJson(res, 502, {
      ok: false,
      error: {
        code: status ? "UPSTREAM_" + status : "UPSTREAM_BLOCKED",
        message: status
          ? "the YouTube CDN refused the audio stream"
          : "the YouTube CDN dropped the connection to this address",
        videoId
      }
    });
  }

  const outHeaders = {
    ...CORS,
    "Content-Type": resolved.mimeType || upstream.headers.get("content-type") || "audio/mp4",
    "Accept-Ranges": "bytes",
    "Cache-Control": "public, max-age=3600",
    "X-Resolver-Client": resolved.client,
    "X-Audio-Bitrate": String(resolved.bitrate || ""),
    "X-Audio-Quality": String(resolved.quality || ""),
    "X-Audio-Total": String(resolved.contentLength || upstream.headers.get("content-length") || ""),
    "X-Audio-Truncated": "false"
  };
  const contentLength = upstream.headers.get("content-length");
  if (contentLength) outHeaders["Content-Length"] = contentLength;
  const contentRange = upstream.headers.get("content-range");
  if (contentRange) outHeaders["Content-Range"] = contentRange;

  res.writeHead(upstream.status, outHeaders);
  if (req.method === "HEAD") return res.end();
  Readable.fromWeb(upstream.body).pipe(res);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS);
    return res.end();
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    return sendJson(res, 405, { ok: false, error: { code: "METHOD_NOT_ALLOWED" } });
  }

  try {
    if (path === "/") {
      return sendJson(res, 200, {
        ok: true,
        service: "storytune-relay",
        purpose: "serves YouTube Music audio from a Render address, for the Insta story composer",
        endpoints: {
          health: "/health",
          audio: "/audio/{videoId}",
          resolve: "/resolve/{videoId}"
        }
      });
    }
    if (path === "/health") {
      return sendJson(res, 200, {
        ok: true,
        service: "storytune-relay",
        startedAt: state.startedAt,
        lastResolve: state.lastResolve,
        lastError: state.lastError,
        clients: CLIENTS.map((c) => c.name)
      });
    }

    const audioMatch = path.match(/^\/audio\/([\w-]{6,20})$/);
    if (audioMatch) return await serveAudio(req, res, audioMatch[1]);

    const resolveMatch = path.match(/^\/resolve\/([\w-]{6,20})$/);
    if (resolveMatch) {
      const resolved = await resolve(resolveMatch[1]);
      return sendJson(res, resolved.ok ? 200 : 503, resolved);
    }

    return sendJson(res, 404, { ok: false, error: { code: "NOT_FOUND", message: "no route for " + path } });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: { code: "INTERNAL_ERROR", message: String(err.message || err) } });
  }
});

server.listen(PORT, () => {
  console.log("storytune-relay listening on " + PORT);
});
