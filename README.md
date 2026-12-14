# Tongchuan — real-time speech translation in one Cloudflare Worker

A single-file, self-hosted simultaneous-interpretation tool for face-to-face
meetings. Open the page on your phone, tap start, and both sides of the
conversation get live bilingual subtitles — each person speaks their own
language, the other reads the translation. Built for cross-border business
meetings where a human interpreter isn't available and generic translator
apps are too slow or drop industry terminology.

Everything runs in **one `worker.js`** on your own Cloudflare account.
API keys live only in Worker secrets; nothing secret is in the code or the page.

## Features

- **Bidirectional, unordered language pairs** — 18 languages, 153 pairs
  (Chinese, English, Turkish, Portuguese, Japanese, Spanish, German, French,
  Indonesian, Greek, Russian, Italian, Arabic, Persian, Korean, Vietnamese,
  Thai, Kazakh). No direction switch: both speakers just talk.
- **Live draft + finalized sentences** — the current sentence streams and
  self-corrects; once finalized it freezes and the translation lands below it.
  History never rewrites itself mid-meeting.
- **Three engines**
  - [Soniox](https://soniox.com) real-time STT + translation (main engine,
    one hop, ~$0.12–0.18/hour of connection time)
  - Gemini Live Translate (optional test engine)
  - Ant Ling Ming audio model (optional, sentence-segmented with a
    terminology glossary, e.g. pinning industry terms)
- **Picture-in-picture subtitles** — keep captions floating over other apps.
- **Shareable guest links** — HMAC-signed owner/guest tokens with expiry and
  per-session time caps, so you can hand a colleague a link without handing
  over your API budget. Rotating one secret revokes every issued link.
- **Reconnect with backoff**, audio-interruption recovery on the client,
  and a zero-key `/lite` fallback page using the browser's built-in speech
  recognition when the main engine is unreachable.
- **No build step, no dependencies** — paste one file into a Worker and deploy.

## Deploy

1. Create a Worker in the Cloudflare dashboard and paste in `worker.js`,
   or use Wrangler: `wrangler deploy worker.js`.
2. Set Worker secrets (Settings → Variables and Secrets):

   | Secret | Required | Purpose |
   |---|---|---|
   | `SONIOX_API_KEY` | yes | Main engine ([soniox.com](https://soniox.com), prepaid) |
   | `GEMINI_API_KEY` | optional | Gemini Live test engine |
   | `ANT_LING_API_KEY` | optional | Ant Ling Ming test engine |
   | `ACCESS_SECRET` | optional | Enables token-gated owner/guest links; unset = open |

3. Open the Worker URL on your phone, allow the microphone, pick a language
   pair, and start talking. Add to home screen to use it like an app.
4. With `ACCESS_SECRET` set, visit `/key` and enter the secret to mint your
   owner link and time-limited guest links.

## How it works

```
phone browser ──mic audio (WebSocket)──▶ Cloudflare Worker ──▶ Soniox / Gemini / Ming
              ◀── draft + final subtitles ──  (keys stay server-side)
```

The Worker relays audio to the selected engine, normalizes three very
different streaming protocols into one subtitle event format, enforces guest
session caps, and serves the entire client UI as inline HTML.

## Notes

- Soniox bills by connection time, including silence — tap stop when done.
- Guest links are irrevocable individually by design; rotate `ACCESS_SECRET`
  to revoke all of them at once.
- This is a personal tool shared as-is; issues and forks welcome.

## License

MIT
