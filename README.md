# Voice Loom

Voice Loom is an experimental multi-character text-to-speech extension for
[SillyTavern](https://github.com/SillyTavern/SillyTavern). It was built for
roleplay/chat logs where one assistant message may contain narration and several
spoken lines from different characters.

The core idea is simple:

```text
SillyTavern message -> sidecar speaker attribution -> mapped character voice -> TTS playback
```

Voice Loom can add a speaker button to messages, detect who is speaking in prose,
switch voices per detected speaker, cache generated audio locally, and play either
full messages or individual tapped dialogue lines.

> **Project status:** experimental / handoff-ready. The extension is usable, but
> the TTS performance-direction layer is limited by the available TTS backends.
> Speaker detection and voice switching are the main stable goals; emotional
> delivery/tone tags should be treated as experimental.

---

## Features

- **Speaker-aware playback** for SillyTavern messages.
- **Per-chat cast list** mapping character names to TTS voices.
- **Narrator voice support** for narration/full-message playback.
- **Tap-to-read** quoted dialogue lines.
- **Full-message playback** with a playback bar.
- **Sidecar LLM attribution** for speaker, tone metadata, and optional tags.
- **Voicebox provider** support.
- **Direct Chatterbox TTS Server provider** support.
- **Chatterbox model mode selector**: Turbo, Original, or Multilingual.
- **Chatterbox Server tuning sliders** for temperature, exaggeration, CFG weight,
  speed, seed, chunk size, and text splitting.
- **Optional Chatterbox Turbo bracket tags** for supported paralinguistic tags.
- **Dynamic delivery for Chatterbox Original**: optional per-line slider scaling
  based on sidecar tone labels.
- **Local browser audio cache** using IndexedDB.
- **Split cache retention**:
  - last 5 user-message full audio entries,
  - last 5 assistant-message full audio entries,
  - 10 or 15 tap-to-read line entries.
- **Cache clear buttons** for user audio, assistant audio, tap-to-read audio, and
  all Voice Loom audio.
- **Voicebox history cleanup** after local caching, when Voicebox is the provider.
- **Per-profile no-think controls** for local sidecar models.
- **JSON-mode hints and repair/fallback logic** for sidecar models that return
  malformed JSON or excessive reasoning text.
- **Master enable/disable toggle** that hides the speaker message-action button
  when disabled.

---

## Requirements

You need:

1. SillyTavern.
2. A TTS backend:
   - **Voicebox**, or
   - **devnen/Chatterbox-TTS-Server**.
3. A SillyTavern Connection Manager profile for the sidecar LLM if you want real
   speaker detection. Local Ollama/OpenAI-compatible profiles can work.
4. A browser with IndexedDB enabled for local audio caching.

Voice Loom does **not** ship TTS models. It only routes text to a running TTS
server and manages speaker attribution/playback inside SillyTavern.

---

## Installation

1. Download or clone this repository.
2. Place the `VoiceLoom` folder in:

```text
SillyTavern/public/scripts/extensions/third-party/VoiceLoom
```

3. Restart SillyTavern or hard-refresh the browser.
4. Open **Extensions** -> **Voice Loom**.
5. Make sure **Enable Voice Loom** is checked.

If the speaker icon does not appear after changing versions, hard-refresh the
browser. SillyTavern/browser caching can keep old extension JavaScript alive.

---

## Quick setup

1. Open **Extensions** -> **Voice Loom**.
2. Choose your **TTS provider**:
   - `Voicebox`, or
   - `Chatterbox TTS Server`.
3. Enter the backend URL.
4. Press **Test Connection**.
5. Choose a **Sidecar connection profile** for speaker attribution.
6. Add characters to the **Cast list** and map each character to a voice.
7. Choose playback style:
   - **Dialogue only**, or
   - **Full message**.
8. Tap the speaker icon on a message, or tap a detected quote if tap-to-read is
   enabled.

---

## Provider setup

### Option A: Voicebox

Default Voicebox URL:

```text
http://localhost:17493
```

Voice Loom sends the selected Voicebox engine with every generation request so
Voicebox should not silently fall back to Qwen unless Qwen is selected.

Supported Voicebox engine selections in the UI include:

- Chatterbox Turbo
- Chatterbox Multilingual
- LuxTTS
- Qwen3-TTS
- Qwen CustomVoice
- TADA
- Kokoro

If you use Voicebox from the same computer as SillyTavern, `localhost` is fine.
If you use SillyTavern from a phone/tablet, use your PC's LAN or Tailscale IP
instead of `localhost`.

#### Voicebox CORS

Voicebox may require SillyTavern's address in `VOICEBOX_CORS_ORIGINS`.

Example for local SillyTavern:

```text
VOICEBOX_CORS_ORIGINS=http://localhost:8000,http://127.0.0.1:8000
```

If accessing SillyTavern from another device, add that address too, separated by
commas.

Voice Loom can delete Voicebox history entries after audio has been cached
locally. This keeps ST playback from filling Voicebox's History tab, but it only
works if Voicebox exposes the history deletion endpoint.

### Option B: Chatterbox TTS Server

Default Chatterbox Server URL:

```text
http://localhost:8004
```

Set **TTS provider** to **Chatterbox TTS Server**, enter the URL, then press
**Test Connection**.

Voice Loom looks for voices from the server's predefined and reference-audio
endpoints. Cast voice IDs are stored as:

```text
predefined:<filename>
clone:<filename>
```

Typical folders on the Chatterbox server side:

```text
voices/           -> predefined voices
reference_audio/  -> cloned/reference voices
```

#### Chatterbox model mode

Voice Loom has a **Chatterbox model mode** dropdown:

- **Turbo**
- **Original**
- **Multilingual**

This must match the model currently loaded in the Chatterbox server. Voice Loom
**does not** restart or swap the Chatterbox server during playback.

All Chatterbox modes use the sidecar for speaker detection. The difference is
how tone metadata is used:

| Chatterbox mode | Sidecar speaker detection | Turbo bracket tags | Dynamic delivery |
| --- | --- | --- | --- |
| Turbo | Yes | Optional / experimental | No |
| Original | Yes | No | Optional |
| Multilingual | Yes | No | No |

---

## Phone / remote use

If SillyTavern is opened from your phone, `localhost` means the phone, not your
PC. Use the PC's LAN IP or Tailscale IP for both SillyTavern and the TTS server.

Example:

```text
SillyTavern on PC:        http://192.168.1.25:8000
Chatterbox TTS on PC:    http://192.168.1.25:8004
Voicebox on PC:          http://192.168.1.25:17493
```

For Chatterbox Server, make sure the server binds to all interfaces if you want
phone access:

```yaml
host: 0.0.0.0
port: 8004
```

If your phone cannot connect, check Windows Firewall and make sure the network is
set to **Private**.

---

## Sidecar attribution

Voice Loom uses a sidecar LLM to label spoken lines before sending them to TTS.
The sidecar is responsible for output shaped like this:

```json
{
  "lines": [
    {
      "speaker": "Gojō Satoru",
      "tone": "mocking and smug",
      "chatterbox_tag": "[chuckle]"
    }
  ]
}
```

A raw JSON array is also accepted:

```json
[
  {
    "speaker": "Gojō Satoru",
    "tone": "mocking and smug",
    "chatterbox_tag": ""
  }
]
```

The sidecar may return:

- `speaker`: a cast character name or `unknown`.
- `tone`: short metadata like `soft but concerned` or `low and threatening`.
- `chatterbox_tag`: optional Turbo-only tag.

Voice Loom includes repair/fallback logic for common model failures:

- markdown-wrapped JSON,
- `{ "lines": [...] }` wrapper objects,
- malformed Chatterbox tag quotes,
- short names like `Satoru` instead of `Gojō Satoru`,
- mojibake/encoding weirdness in names,
- sidecar responses that dump reasoning instead of JSON.

If the sidecar fails completely, Voice Loom falls back to local guessing. Local
guessing is best-effort only and may mark a line as `unknown`.

### No-think controls

Some local models, especially thinking-tuned Qwen variants, may write huge
reasoning traces instead of returning the JSON. Voice Loom includes per-profile
no-think toggles:

- **Soft**: appends `/no_think` to the prompt.
- **Hard**: sends `think=false`, `enable_thinking=false`, and related payload
  flags where supported.

These toggles are stored per SillyTavern Connection Manager profile.

### Sidecar visibility

Voice Loom tries to route the sidecar request through SillyTavern's live
`ConnectionManagerRequestService` first, which is the path most likely to show
terminal logs like `Chat Completion request` and `Chat Completion response`.
If it has to fall back to the shared/imported service path, terminal visibility
may be reduced. Browser console logs are also emitted for sidecar send/receive
and parsed attribution.

---

## Tone labels and Chatterbox tags

Voice Loom stores tone labels, but most TTS models do **not** obey natural
language tone notes directly.

For example:

```text
soft but concerned
```

is useful metadata for Voice Loom, but Chatterbox Turbo does not necessarily
perform that phrase as an instruction.

### Chatterbox Turbo tags

Turbo tags are experimental and should be used sparingly. Supported tags are:

```text
[laugh]
[chuckle]
[gasp]
[cough]
[sigh]
[groan]
[sniff]
[shush]
[clear throat]
```

If your backend reads tags aloud instead of performing them, disable:

```text
Send supported Chatterbox Turbo bracket tags in generated text
```

### Chatterbox Original dynamic delivery

For Chatterbox Original, Voice Loom can optionally use sidecar tone labels to
scale slider values per line. This is not a perfect acting system. It is a small
heuristic layer that nudges temperature/exaggeration/CFG based on broad tone
buckets like intense, soft, or playful.

---

## Playback behavior

Voice Loom can play:

- quoted dialogue only,
- full messages,
- user messages,
- assistant messages,
- narration through a narrator voice if mapped.

The speaker icon appears in the message action bar when Voice Loom is enabled.
Disabling Voice Loom removes the message-action button from view and stops
active playback.

Tap-to-read and full-message playback both resolve attribution before TTS so the
right mapped voice can be selected.

---

## Audio cache

Generated audio is cached locally in the browser using IndexedDB.

Retention windows:

- Full user-message audio: last 5 user messages.
- Full assistant-message audio: last 5 assistant messages.
- Tap-to-read audio: 10 or 15 recent lines.

Cache buttons:

- **Clear user message audio**
- **Clear assistant message audio**
- **Clear tap-to-read lines**
- **Clear all Voice Loom audio**

Changing provider, model mode, tag settings, cast mapping, or generation sliders
changes the cache identity so old audio is not silently reused for the wrong
voice/backend/settings.

---

## Troubleshooting

### The speaker button is missing

- Check **Enable Voice Loom**.
- Hard-refresh the browser.
- Make sure the extension folder is installed in the correct third-party path.

### The sidecar never seems to run

- Select a **Sidecar connection profile**.
- Check the browser console for `[Voice Loom]` logs.
- Make sure the selected profile can complete a normal SillyTavern request.
- Clear stale attribution/audio cache if old failed data is being reused.

### A line says speaker is unknown

- Add the character to the Cast list.
- Make sure the sidecar can choose from the exact character name.
- Check whether the model returned malformed JSON.
- Try a stronger sidecar model or enable no-think/JSON mode.

### Qwen or another local model writes a huge reasoning trace

- Enable Soft and Hard no-think for that sidecar profile.
- Keep **Sidecar max tokens** low, such as 800 or 1500.
- Enable **Force JSON mode for sidecar when supported**.
- Consider using a non-thinking instruct model for the sidecar.

### Voicebox keeps downloading/running Qwen

- In Voice Loom's Voicebox settings, set the engine explicitly.
- Use **Chatterbox Turbo** if that is your intended Voicebox engine.
- Qwen model size settings only apply when a Qwen engine is selected.

### Chatterbox skips or stutters through text

- Disable prefetch if enabled.
- Enable server text splitting.
- Lower chunk size.
- Avoid generating large full-message stitched audio on a busy GPU.
- Check that the TTS server is not being overloaded by other local models.

### Chatterbox reads `[laugh]` out loud

- Disable Turbo bracket tags.
- Confirm the server is actually running Turbo, not Original/Multilingual.
- Some wrappers/backends may expose tag UI but still mishandle tags during
  generation.

### Phone cannot reach the TTS server

- Do not use `localhost` from the phone.
- Use the PC's LAN/Tailscale IP.
- Bind the TTS server to `0.0.0.0`.
- Check firewall rules for Python/Node.

---

## Development notes

High-level pipeline:

```text
message render
  -> add speaker action button
  -> extract quoted lines / segments
  -> sidecar attribution pass
  -> normalize/fuzzy-map speaker names
  -> resolve cast voice
  -> provider adapter
      -> Voicebox /generate, or
      -> Chatterbox Server /tts
  -> cache audio blob in IndexedDB
  -> playback
```

Main files:

```text
index.js      main extension logic
style.css     UI styling
manifest.json SillyTavern extension manifest
README.md     documentation
```

Provider-specific behavior should ideally stay behind adapter functions. The
sidecar should remain the speaker-attribution layer, not a full narrative engine.

---

## Known limitations

- Voice Loom cannot force a TTS model to act emotionally if the backend does not
  support that control path.
- Tone labels are metadata unless translated into supported backend controls.
- Chatterbox Turbo tag behavior depends on the actual server/wrapper/model path.
- Chatterbox model switching is server-side. Voice Loom's model dropdown is a
  routing/capability hint and should match the already-loaded server model.
- Sidecar output quality depends heavily on the selected model and prompt
  compliance.
- Local guessing is not a replacement for the sidecar.
- Large local TTS models can stutter if GPU/CPU resources are already saturated.

---

## Handoff / future work

Potential next steps for anyone continuing the project:

- Add a clean provider-adapter interface instead of growing `index.js` further.
- Add a built-in tag test utility for Chatterbox Turbo.
- Add a sidecar output inspector/debug panel in the UI.
- Improve quote segmentation for unusual prose formats.
- Add better narrator/unknown-speaker handling.
- Add import/export for cast voice mappings.
- Add automated tests for JSON repair and speaker fuzzy matching.
- Split cache/attribution/provider/playback into separate modules.

---

## License

No license is declared in this package yet. Add a license before publishing if
you want other people to legally reuse, fork, or maintain the project.
