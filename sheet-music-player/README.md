# Sheet music player

Upload photos, screenshots or a PDF of sheet music; Claude reads the notes and the page plays every part
(solo/mute per voice, tempo, transpose, verses, lyrics), with a double-check and tap-to-fix editor.

## Deploy on Vercel

1. In Vercel, **Add New → Project**, import the `foo` GitHub repository.
2. Set **Root Directory** to `sheet-music-player`. Framework preset: **Other**. No build command.
3. Under **Environment Variables** add:
   - `ANTHROPIC_API_KEY` — your Claude API key (from platform.claude.com → API keys). Required.
   - `APP_PASSWORD` — optional. If set, visitors must enter it before Claude reads music,
     so strangers can't spend your API credit.
4. Deploy. Pick the branch that has this folder (or merge it to your main branch first).

Reading a page calls the Claude API (`claude-opus-5-5`) through `api/claude.js`, billed to your API account.
Playback, editing and recordings work without it.
