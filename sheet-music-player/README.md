# Sheet music player

Upload photos, screenshots or a PDF of sheet music; Claude reads the notes and the page plays every part
(solo/mute per voice, tempo, transpose, verses, lyrics), with a double-check and tap-to-fix editor.

## Deploy on Vercel

1. Get an AI key (one is enough):
   - **Google Gemini (free tier):** go to https://aistudio.google.com, sign in with a Google account,
     choose **Get API key → Create API key**, and copy it.
   - **Claude:** platform.claude.com → API keys (pay-as-you-go).
2. In Vercel, **Add New → Project**, import the `foo` GitHub repository.
3. Set **Root Directory** to `sheet-music-player`. Framework preset: **Other**. No build command.
4. Under **Environment Variables** add:
   - `GEMINI_API_KEY` — your Gemini key, and/or `ANTHROPIC_API_KEY` — your Claude key.
   - `AI_PROVIDER` — optional, `gemini` or `claude` when both keys are set (default `gemini`).
   - `GEMINI_MODEL` — optional, the Gemini model to use (default `gemini-3.8-flash`).
   - `APP_PASSWORD` — optional but recommended: visitors must enter it before the AI reads music.
5. Deploy from the branch that has this folder (or merge it into your main branch first).

Reading a page calls the AI through `api/read.js`. Playback, editing and recordings need no key.
