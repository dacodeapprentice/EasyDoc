# Deploying EasyDoc on Vercel

EasyDoc builds into a static Vite frontend (`dist/`) paired with a Node.js serverless function at `api/translate.ts` for document translation.

## Environment Variables

Set the following server-only variables in your Vercel project (**Settings → Environment Variables**) for Production, Preview, and Development:

| Variable | Required | Scope | Description |
| --- | --- | --- | --- |
| `DEEPL_API_KEY` | Optional (Primary when set) | Server-only | DeepL API key for document translation. Never prefix this with `VITE_`. |
| `GEMINI_API_KEY` | Optional (Fallback) | Server-only | Google Gemini API key used if DeepL is unavailable or unconfigured. Never prefix this with `VITE_`. |
| `TRANSLATE_PROVIDER_ORDER` | Optional | Server-only | Comma-separated provider order (default: `deepl,gemini,mymemory`). |
| `MYMEMORY_EMAIL` | Optional | Server-only | Contact email passed to keyless MyMemory fallback to raise free daily quota from 5,000 to 50,000 chars/day. |
| `DEEPL_API_URL` | Optional | Server-only | Override DeepL base URL. If unset, `:fx` keys use `https://api-free.deepl.com` and Pro keys use `https://api.deepl.com`. |
| `DEEPL_PT_VARIANT` | Optional | Server-only | Target variant for Portuguese (`PT-PT` default or `PT-BR`). |
| `DEEPL_EN_VARIANT` | Optional | Server-only | Target variant for English (`EN-GB` default or `EN-US`). |
| `TRANSLATE_DIAG` | Optional | Server-only | Set to `true` to enable `GET /api/translate?diag=1` diagnostics. |

> **No API key?** Translation works out of the box using the keyless **MyMemory** fallback on the server (and **Chrome/Edge's built-in `Translator` API** when supported). Adding `DEEPL_API_KEY` or `GEMINI_API_KEY` automatically upgrades translation quality.
> **Note:** Free DeepL keys end with `:fx`. Add the key in Vercel and redeploy.
> **Local development:** Copy `.env.example` to `.env` and set `DEEPL_API_KEY` and/or `GEMINI_API_KEY` there when running locally. Never commit `.env`.

## Deploy Steps (Vercel)

### Option A: Vercel Dashboard (Git)
1. Push this repository to GitHub, GitLab, or Bitbucket.
2. In the [Vercel Dashboard](https://vercel.com/new), import the repository.
3. Verify the build settings (Vercel detects Vite automatically):
   - **Framework Preset:** `Vite`
   - **Build Command:** `npm run build`
   - **Output Directory:** `dist`
4. Open **Environment Variables** and add `DEEPL_API_KEY` (and optionally `GEMINI_API_KEY` as fallback).
5. Click **Deploy**. Vercel serves the static bundle from `dist/` and automatically mounts `api/translate.ts` at `/api/translate`.

### Option B: Vercel CLI
1. Install the CLI if needed: `npm i -g vercel`
2. Link and configure environment variables:
   ```bash
   vercel env add DEEPL_API_KEY
   vercel env add GEMINI_API_KEY
   ```
3. Deploy to production:
   ```bash
   vercel --prod
   ```

## Local Development
- **Full-stack Express + Vite server (AI Studio / local):**
  ```bash
  npm run dev
  ```
- **Production Express build test:**
  ```bash
  npm run build && NODE_ENV=production npm start
  ```
