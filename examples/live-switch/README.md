# Live switch page

Start a call and change its face, voice and role while it runs. It also counts
frame gaps and confirmation times, for the first GPU test of live switching.

It's an internal test page. It isn't part of the published package.

1. Build the SDK's browser bundle from the repository root: `npm run build:umd`.
2. Copy `session.example.json` to `session.json` (git ignores it) and fill in
   the IDs. The avatars must be Cara 4 on the same model, and the voices both
   Cartesia or both Fish Audio.
3. Run it, keeping the key out of your shell history:

   ```bash
   ANAM_API_KEY=… node examples/live-switch/server.mjs
   ```

4. Open http://127.0.0.1:3180.

| Setting | Use |
| --- | --- |
| `ANAM_API_URL` | Another API, such as a Lab preview. Default `https://api.anam.ai` |
| `VERCEL_BYPASS_FILE` | A file with the preview's automation bypass secret |
| `PORT` | Default 3180 |
| `environment.podName` and `environment.namespace` in `session.json` | Send the call to a devspace pod |
| `personaConfig.enableAudioPassthrough` in `session.json` | Play your own audio file instead of using an LLM. Leave out `voiceId`, `llmId`, `tools` and `roles`, and list `liveSwitch.avatarIds` |

The organization needs the `live_avatar_switch` flag. Without it, Lab ignores
`liveSwitch` and every switch is refused.
