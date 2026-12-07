# Setup

## Normal install

Run:

```sh
npm install --global hermes-live-voice
hermes-live setup
hermes dashboard
```

Setup enables Hermes' private API bridge, creates a bridge credential when needed, installs the Dashboard plugin, checks both runtimes, and starts the user services. It preserves an existing provider selection, otherwise uses an available OpenAI/Gemini key or defaults to OpenAI. Local models require an explicit `--provider local`. Existing custom or remote Hermes API endpoints are never reconfigured.

If activation fails, run:

```sh
hermes-live doctor
hermes-live doctor --provider-smoke
```

Both commands suppress credentials and print the next concrete fix.

`hermes-live launch-check` checks the plugin, gateway, provider connection, and a bounded Hermes worker separately. It rejects mock mode. Follow it with a Dashboard conversation to verify microphone capture, playback, interruption, and completion notices.

To create a support bundle, run `hermes-live diagnostics`. The private JSON file excludes logs, prompts, task results, audio, and secret values.

## Local voice

Choose local voice explicitly:

```sh
hermes-live setup --provider local
```

On Apple Silicon, this uses `uv` to install and run `speech-to-speech==1.0.0`.
The managed voice stack uses Parakeet STT, a 4-bit MLX language model, Qwen3-TTS, VAD, and realtime WebSocket transport.
It installs a private launchd service and waits for the models.
Then it proves a structured task tool call and spoken receipt before it starts the gateway.
This warms the first real inference path.
No second terminal is needed.

The managed profile requires at least 12 GB of physical memory; use 16 GB or more when possible. Setup checks this before downloading models. Other applications and available memory can strongly affect speech latency. Setup moves an implicit local endpoint to a nearby free port when needed; an explicit `HERMES_LIVE_LOCAL_URL` is never changed.

The `hermes-live local` commands are for diagnostics and development:

```sh
hermes-live local status
hermes-live local logs
hermes-live local restart
hermes-live local uninstall  # remove the managed service
hermes-live local run       # foreground debugging
hermes-live local command   # print the pinned command
```

On Linux, Windows, CUDA systems, or a separate voice host, run [Hugging Face speech-to-speech](https://github.com/huggingface/speech-to-speech) in `realtime` mode and set:

```sh
HERMES_LIVE_PROVIDER=local
HERMES_LIVE_LOCAL_URL=ws://127.0.0.1:8765/v1/realtime
```

Local endpoints must be loopback by default. A trusted network endpoint requires `HERMES_LIVE_LOCAL_ALLOW_REMOTE=true`; public endpoints must also use `wss://`. The upstream server has no authentication of its own, so do not expose it directly.

Short plain-text Hermes answers are spoken exactly. Longer answers, Markdown,
links, and error replies pass through the local model for a brief spoken summary
with tools disabled. Speech recognition still depends on the configured upstream
STT model; this does not add Mandarin recognition to the managed Parakeet profile.

Saved-chat requests wait up to two minutes for Hermes tools and the final answer.
Set `HERMES_LIVE_HERMES_CHAT_TIMEOUT_MS` in the managed configuration when a
different limit is needed. Without that setting, the limit is the greater of
120000 ms and `HERMES_LIVE_HERMES_TIMEOUT_MS`. Ordinary API requests keep their
30000 ms default. The stream idle timeout only applies to background run streams.

## Hosted providers

```sh
# Gemini Live
GEMINI_API_KEY=... hermes-live setup --provider gemini

# OpenAI Realtime
OPENAI_API_KEY=... hermes-live setup --provider openai

# Text-only development
hermes-live setup --provider mock
```

OpenAI Realtime uses `gpt-realtime-2` and automatic server VAD by default. Leave the microphone open for multiple turns. Set `OPENAI_REALTIME_TURN_DETECTION=disabled` only for manual turn submission, or `semantic_vad` for semantic turn detection. Explicit existing settings are preserved. Set
`OPENAI_REALTIME_MODEL=gpt-realtime-1.5` when you want the faster
non-reasoning Realtime path. OpenAI user transcripts use
`gpt-4o-mini-transcribe` by default. Set `OPENAI_REALTIME_INPUT_TRANSCRIPTION_LANGUAGE` to a two-letter language code when a known language needs a hint. Set `OPENAI_REALTIME_INPUT_TRANSCRIPTION_MODEL=disabled` to turn input transcription off.

Provider secrets can come from the process environment, an existing managed config, or `~/.hermes/.env`. Setup prompts without echoing missing values. The normal local install generates its internal Hermes bridge key automatically. Secret command-line flags are deliberately unsupported.

## Configuration

Managed settings live at:

```txt
$HERMES_HOME/hermes-live/config.env
```

The directory is `0700` and the file is `0600` on POSIX systems. The parser accepts only known keys and JSON strings; it refuses symlinks, duplicate or unknown keys, unsafe permissions, and oversized files. Environment variables take precedence. Project `.env` files are not loaded.

Common settings:

| Setting | Default | Purpose |
| --- | --- | --- |
| `HERMES_BASE_URL` | `http://127.0.0.1:8642` | Hermes API Server |
| `HERMES_MODEL` | Hermes profile default | Optional literal model override; normally leave unset |
| `HERMES_LIVE_HERMES_CHAT_TIMEOUT_MS` | greater of `120000` and the ordinary request timeout | Time to wait for a saved-chat answer, including tool execution |
| `HERMES_LIVE_PROVIDER` | `openai` unless setup preserves/detects another hosted provider | `openai`, `gemini`, `local`, or `mock` |
| `HERMES_LIVE_LOCAL_URL` | `ws://127.0.0.1:8765/v1/realtime` | Hugging Face realtime endpoint |
| `GEMINI_MODEL` | `gemini-3.1-flash-live-preview` | Gemini Live model |
| `GEMINI_LIVE_SESSION_RESUMPTION` | `false` | Opt in to Gemini Developer API socket recovery within a voice session |
| `OPENAI_REALTIME_MODEL` | `gpt-realtime-2` | OpenAI Realtime model |
| `OPENAI_REALTIME_TURN_DETECTION` | `server_vad` | Automatic turns; `disabled` is manual submission |
| `HERMES_LIVE_HOST` / `HERMES_LIVE_PORT` | `127.0.0.1` / first free port from `8788` | Gateway listener |
| `HERMES_LIVE_AUTH_TOKEN` | unset | Required for network-accessible gateway binds |
| `HERMES_LIVE_MAX_SESSIONS` | `1` local / `8` hosted | Concurrent voice sessions; match the provider pool |
| `HERMES_LIVE_MAX_CONCURRENT_TASKS` | `3` | Bounded worker slots |
| `HERMES_LIVE_MAX_QUEUED_TASKS` | `32` | Bounded pending work |
| `HERMES_LIVE_TRUST_DECLARED_READ_ONLY` | `false` | Allow declared read-only work to share slots |
| `OPENAI_REALTIME_INPUT_TRANSCRIPTION_MODEL` | `gpt-4o-mini-transcribe` | OpenAI user transcript model, or `disabled` |
| `OPENAI_REALTIME_INPUT_TRANSCRIPTION_LANGUAGE` | unset | Optional lowercase ISO-639-1 language hint |

Use [.env.example](../.env.example) for containers and `hermes-live print-config` to inspect every resolved value with secrets redacted. `HERMES_LIVE_CONFIG_FILE` selects a different managed file.

### Recover a Gemini Live connection

For the Gemini Developer API, set `GEMINI_LIVE_SESSION_RESUMPTION="true"` in the
gateway's managed `config.env`, or set the process environment variable to
`true`. The setting applies after restarting the gateway. To roll back, remove
the setting or set it to `"false"` and restart. Process environment values
override the managed file. Enterprise/Vertex sessions keep their previous
behavior.

During recovery the client WebSocket, background task inbox, and voice history
capture are kept. Input sent during recovery is dropped with a recoverable
error. If audio was interrupted, end the microphone stream or wake Sunny again
before repeating the request. The gateway drops the remainder of an interrupted
stream rather than forwarding a partial command or replaying audio.
Between settled turns Gemini may restore the model context from a current
checkpoint. Without a current checkpoint, or if the handle is rejected or
Gemini sends output before confirmed new input, the gateway starts a fresh
model conversation. Explicit cancellation
that replaces a streaming socket also starts a fresh Gemini conversation.
Task inbox events still arrive during recovery; spoken task notices wait for
new user input after a successful resume.

Recovery does not prevent idle timeouts or keep the old socket alive. Outside
the trusted Xiaozhi relay flow, a new client voice session starts with fresh
Gemini context. A gateway restart always starts fresh. See [Xiaozhi listening
and Gemini context](#xiaozhi-listening-and-gemini-context) for the device
window. If the bounded recovery fails, the client receives the existing
provider-closed error.

### Save unbound Gemini conversations

Set `HERMES_LIVE_SAVE_VOICE_HISTORY="true"` in the gateway environment or managed
`config.env` and restart the gateway. This is off by default. It applies to
Gemini `unbound` sessions using the configured default gateway identity, in
either Original or Custom mode.

Run Live Voice on the same host, as the same OS user, with `HERMES_HOME`
pointing to the profile served by the local Hermes gateway (default `~/.hermes`).
The importer uses the local client's authenticated `session.mutate` import
operation, verified with Hermes Agent v0.22.5. If `python3` cannot import Hermes'
client and its dependencies, set `HERMES_LIVE_HISTORY_PYTHON` to the absolute
path of the Hermes runtime's Python. For a source checkout that is not
installed in that interpreter, set `HERMES_LIVE_HISTORY_HERMES_ROOT` to the
absolute checkout path. For a managed Hermes checkout, the importer uses its
already-installed dependency environment, so the configured Python may be the
managed base interpreter. No Dashboard or API key is needed for this import.

End an unbound voice call and open **Sessions → History** in Hermes Dashboard.
The new session is titled `Voice · <session ID>` and can be resumed in Chat.
Only audio transcriptions are captured. An interrupted assistant response is
omitted because the gateway cannot tell how much the device played. Capture
keeps up to 512 messages and 256,000 text characters per call, and logs when a
limit is reached.

Unconfirmed conversations are temporarily checkpointed under a private
`voice-history-*` directory beside `HERMES_LIVE_TASK_STATE_FILE`. The gateway
retries these on startup and every 30 seconds while enabled and removes the
file after a matching Hermes import receipt. A hard exit can lose fragments
that had not yet reached the checkpoint. Import warnings include a reason code
(for example `dependency_missing`, `profile_mismatch`, or `gateway_import_rejected`)
without logging transcript text or raw Python errors. Disabling the option also
pauses pending retries.

### Direct Music Assistant tools for Gemini Live

The gateway can route simple music requests directly from Gemini Live to Music
Assistant without a Hermes Agent turn. It adds `music_play`, `music_control`,
`music_volume`, and `music_status` alongside the existing Hermes tools, also
in unbound voice sessions. The Music Assistant catalog, player IDs, media URIs
and raw results stay in the gateway. The connection is lazy and reused across
voice sessions; each session remembers only its own last explicitly selected
speaker for playback or volume. Status queries do not change that selection.

| Setting | Default | Purpose |
| --- | --- | --- |
| `DIRECT_MCP_ENABLED` | `false` | Enable Direct MCP. |
| `DIRECT_MCP_MUSIC_ENABLED` | `false` | Enable the Music Assistant adapter; both switches must be on. |
| `DIRECT_MCP_MUSIC_SILENT_SUCCESS` | `false` | Skip spoken confirmation for successful direct playback, control and volume commands unless the user asks to hear the result. |
| `MUSIC_ASSISTANT_MCP_URL` | unset | Full Streamable HTTP endpoint. [FastMCP](https://www.music-assistant.io/plugins/fastmcp-server/) defaults to `/mcp/v1`; the built-in MCP server uses `/mcp`. A missing or malformed URL leaves the feature disabled. |
| `MUSIC_ASSISTANT_MCP_TOKEN` | unset | Bearer token for the selected endpoint. Use HTTPS if sending a token outside an isolated network. |
| `MUSIC_ASSISTANT_DEFAULT_PLAYER` | unset | Exact Music Assistant player name or ID. Selection order: explicitly named speaker, last explicit choice for control in this voice session, the Sunny device's existing player mapping, this default, then clarification. |
| `MUSIC_ASSISTANT_YANDEX_PROVIDER` | unset | Optional exact Yandex Music account instance ID (for example `yandex_music--Ab12Cd34`). An explicitly supplied account takes priority. A library alias that does not prove the account is insufficient for a personal request. |
| `DIRECT_MCP_FALLBACK_TO_HERMES` | `true` | Submit an eligible pre-write failure to the existing Hermes background task route once, if the request has enough speaker context. Complex, memory-based requests continue to use normal Hermes delegation. |
| `DIRECT_MCP_TIMEOUT_MS` | `5000` | Direct-operation deadline in milliseconds, including time queued inside the adapter. Range `100`–`30000`; invalid values use the default. |

#### Enable and test

1. Use a separate test gateway with an existing test Hermes API configuration.
   From the fork checkout, run `npm ci` and `npm run build` (development
   requires Node 22.12 or newer). Keep your existing Gemini model, voice and
   prompt configuration. The project `.env` is not loaded automatically:
   pass variables into the gateway process or add them to its separate managed
   config using the existing `KEY="value"` syntax.
2. Provide the test Music Assistant endpoint and token through that same
   config. The token must have access to the chosen speaker and the appropriate
   search, player, playback, volume, and queue tools in the existing Music
   Assistant permissions. Use the endpoint URL printed by the configured
   Music Assistant plugin; no server changes are required if it is already set up.

   ```dotenv
   HERMES_LIVE_PROVIDER=gemini
   DIRECT_MCP_ENABLED=true
   DIRECT_MCP_MUSIC_ENABLED=true
   DIRECT_MCP_MUSIC_SILENT_SUCCESS=false
   MUSIC_ASSISTANT_MCP_URL=https://music.example/mcp/v1
   MUSIC_ASSISTANT_MCP_TOKEN=
   MUSIC_ASSISTANT_DEFAULT_PLAYER="Living Room"
   DIRECT_MCP_FALLBACK_TO_HERMES=true
   DIRECT_MCP_TIMEOUT_MS=5000
   ```

3. Run `node dist/cli.js print-config` in the same environment to confirm
   `directMusic` is present and credentials are redacted. Start the test
   instance with `node dist/cli.js serve`. Open a fresh Sunny voice session
   against that gateway. Try a song by title and artist, pause/resume, next
   track, volume up, current track, and a second speaker. Open a separate
   voice session to verify that it does not inherit the previous speaker.
   Test My Wave with the actual Yandex account and test playback on the
   external speaker. Validate ordinary dialogue and a non-musical Hermes
   request with the MCP endpoint unreachable from the test gateway.
4. To return to the previous behavior, set either switch to `false` and
   restart the test gateway. Reconnect Sunny to negotiate the previous tool
   set. A Hermes task accepted before the switch change remains an ordinary
   durable task.

#### Automatic Music Assistant ducking for Sunny

The gateway can lower a specific Music Assistant player while Sunny is in a
conversation. It shares the existing Music Assistant MCP transport. It does
not add model tools or change the prompt, and works with both Direct MCP Music
switches disabled. Enable those switches separately if you also want Gemini to
control the user's music volume. The automatic path never delegates to Hermes.

| Setting | Default | Purpose |
| --- | --- | --- |
| `AUDIO_DUCKING_ENABLED` | `false` | Allow the gateway to negotiate relay voice lifecycle and duck mapped players. |
| `AUDIO_DUCKING_PLAYERS` | unset | JSON object mapping exact authorized Xiaozhi `device-id` values to Music Assistant `player_id` values. No fallback player is used. |
| `AUDIO_DUCKING_VOLUME_PERCENT` | `25` | Remaining percentage of the player's user volume, rounded down (1–99). |
| `AUDIO_DUCKING_IDLE_MS` | `2000` | Time to listen for a follow-up after estimated playback ends (100–30000 ms). |
| `AUDIO_DUCKING_TIMEOUT_MS` | `120000` | Inactivity watchdog for a missing terminal event (1000–600000 ms). Ongoing input activity or output extends it; continuous microphone PCM does not. |

Use the existing `MUSIC_ASSISTANT_MCP_URL`, `MUSIC_ASSISTANT_MCP_TOKEN` and
`DIRECT_MCP_TIMEOUT_MS`. An unusable MCP URL or missing/invalid mapping disables
ducking; check the sanitized `audioDucking` section of `hermes-live print-config`.

```sh
export AUDIO_DUCKING_ENABLED=true
export AUDIO_DUCKING_PLAYERS='{"02:00:00:00:00:02":"ma-player-id"}'
export AUDIO_DUCKING_VOLUME_PERCENT=25
export AUDIO_DUCKING_IDLE_MS=2000
export AUDIO_DUCKING_TIMEOUT_MS=120000
export MUSIC_ASSISTANT_MCP_URL=https://music.example/mcp/v1
```

Set the MCP token separately if the endpoint requires one. For the Hermes Live
managed config, double-quote and escape the JSON as a string:
`AUDIO_DUCKING_PLAYERS="{\"02:00:00:00:00:02\":\"ma-player-id\"}"`.
Copy the `device-id` from the relay's **Authenticated successfully. Device:**
log entry (use each device's own value, including letter case). From your
authorized MCP client's `players_list_players` (FastMCP) or `get_players`
(built-in endpoint) result, copy the exact `player_id` of the individual
speaker. With FastMCP this can be a Music Assistant Universal Player that wraps
one speaker's output protocols. Map all Xiaozhi devices controlling the same
speaker to that same visible Music Assistant `player_id`; do not map its hidden
output protocols separately. Do not select a group, a sync leader or member,
or use the display name. Grant the
gateway permission to read players and set the target player's volume.

**Apply and disable manually**

1. Build the gateway from this fork. On a separate copy of the Xiaozhi relay,
   check and then apply [`xiaozhi-audio-ducking.patch`](../xiaozhi-audio-ducking.patch)
   from the relay root: `git apply --check /path/to/xiaozhi-audio-ducking.patch`,
   then `git apply /path/to/xiaozhi-audio-ducking.patch`. The baseline is Parrot
   `1.0.0` at `9bed4821491a6c526a2445c27e7889d4eb848ec4`, **with Sunny's prior
   Hermes Live v6 integration** in `app.js`, `providers/config.js` and
   `providers/hermes-live.js`. The patch expects Git blob prefixes `77ea245`
   for `app.js` and `eaa747f` for `providers/hermes-live.js` (compare with
    `git hash-object <file>`). The patch does not add that integration.
2. With the base ducking patch already applied, check and then apply
   [`xiaozhi-audio-ducking-lifecycle.patch`](../xiaozhi-audio-ducking-lifecycle.patch)
   the same way. It waits for the device WebSocket's send buffer and handles a
   new response starting while the previous queue is still draining.
3. Check and apply
   [`xiaozhi-audio-ducking-drain-timeout.patch`](../xiaozhi-audio-ducking-drain-timeout.patch)
   after both patches. It gives the encoder and transport five seconds to drain
   once the relay's paced audio queue is empty, then releases the gate on
   `tts:stop` without reporting a drain it could not confirm. This patch is
   optional only if you are not installing the Barge-in patch.
4. With all three applied, check and apply
   [`xiaozhi-barge-in.patch`](../xiaozhi-barge-in.patch). It retires the output
   Opus encoder on abort, drops old output while preserving microphone input,
   and checks response generations with a compatible Gemini gateway.
5. Verify on a separate gateway/relay first; then restart your services manually
   when ready. Make sure a reverse proxy passes the optional
   [relay lifecycle headers](client-protocol.md#optional-relay-voice-lifecycle).
   Avoid separate gateway instances managing the same speaker concurrently.
6. To roll back Barge-in, check `git apply -R --check /path/to/xiaozhi-barge-in.patch`
   and then reverse that patch. To remove the relay changes entirely, reverse
   the other patches in reverse order too. To disable only ducking, stop the
   gateway gracefully and set `AUDIO_DUCKING_ENABLED=false` for its next start.
   The patched relay can stay in place. Neither action changes Direct MCP Music
   settings.

The Barge-in patch also runs against older gateways without response fencing;
those connections cannot correlate every late response. With stock clients the
relay cannot clear Opus or PCM that is already queued on the device, or retract
samples handed to its audio driver. The ordinary `tts:stop` remains the
end-of-stream signal. A minimal client extension would accept a generation-scoped
abort, discard queued Opus and PCM for that answer without pausing microphone
capture, and optionally acknowledge when the playback queue has been flushed.
`auto` and `manual` clients that mute capture during playback still need their
existing wake word or control to start a new recording.

**Check on Xiaozhi Desktop and ESP32**

Connect each client through the patched Xiaozhi relay. A Desktop profile
connected directly to Hermes Live does not send the relay extension. Identify
the authorized `device-id`. With music at 60%, trigger wake word (or the
client's listen control if it cannot report one). Verify that
only the matching speaker drops towards 15%. Ask two questions without an
extended pause, interrupt a long response, then verify the level returns only
after the last audible response. Repeat with no music, during a stop or mute,
and with the device disconnected while ducked. With Direct Music enabled, ask
for 40% during the conversation (expect roughly 10% while ducked, then 40%).
Also change the slider directly in Music Assistant and verify Sunny does not
restore the old level. In an isolated test, deny MCP access and confirm voice
still works.
Run a background task that takes longer than the follow-up window. Check that
music returns to its regular level after the acknowledgement, ducks again for
the completion notice or spoken result, and restores after the matching relay
drain. A silent music command should release without producing an audio frame.

On an isolated speaker, drop MCP connectivity while the level is low. Restore
connectivity and check that the original level returns without another duck
cycle. Repeat with mute/unmute and temporarily unavailable player feedback.
Then terminate the test gateway while the level is low and start it again with
the same task-state path, MCP endpoint and player mapping; check that a recent,
still-matching duck is recovered. Repeat after changing the slider to a
different level while the gateway is down; that choice should be preserved.
Test a long or interrupted answer with a delayed or missing relay drain, and
confirm that the gateway keeps the music low through estimated playback while
the separate listening timer still controls when the relay connection closes.

With `HERMES_LIVE_LOG_LEVEL=debug` in the gateway process, inspect `Audio ducking`
entries for activation source, player, volumes, drain, follow-up, and skips.
Skip entries include a reason and the normalized player state, level, mute,
power and group flags when the player was found. Correlate `awaiting relay
drain`, `finished sending audio`, and the playback generation with the relay's
`Hermes relay drained generation` log. `restore command acknowledged` means MCP
returned successfully; a later read can report `restore feedback settled`.
`speech activity` identifies Gemini VAD `ACTIVITY_START` / `ACTIVITY_END` and
logs `audioOffsetMs` when supplied (relative to the provider audio stream, not
wall-clock latency). `cancelled pending restore` reports the reason and time
left on the follow-up timer. `sinceActivationMs` measures from the triggering
event as seen by the gateway to the MCP acknowledgment, including reported
pre-connect delay for relay wake signals. It excludes acoustic detection and
unmeasured network transit. `commandMs` measures the MCP write round trip.
Measure when the Bluetooth speaker actually changes loudness separately.

**Playback limits.** The relay reports sending its last Opus frame. It cannot
confirm physical playback. The gateway uses the later of its PCM estimate and
a matching drain, then adds a 500 ms client margin and the configured
follow-up window. When a response contains audio but no drain arrives, it
allows up to five extra seconds. A late transcript alone cannot cancel a
pending release; new VAD, a tool call or a new answer can. Slow MCP or device
I/O can still leave the first audio audible at the previous level.

**Volume recovery.** The gateway journals the target and original level before
sending a write, in a separate file beside `HERMES_LIVE_TASK_STATE_FILE` scoped
to the configured MCP endpoint. Recovery only considers still configured
player IDs. Restoring requires a fresh, safe snapshot matching a recent
temporary level (at most ten minutes old); off, muted, missing and grouped
players are left alone while their snapshot is retained. The gateway checks
again for up to twelve seconds per reconciliation, and revisits unresolved
entries on a later interaction or restart. If it sees a different user level,
it does not restore the old one. During a long active interaction, a player
that has not yet been ducked is checked at a lower rate after the initial
window, so music started externally can still be ducked.

The supported MCP volume commands lack compare-and-set and a separate ducking
gain. A manual change can still race an already-sent write, and a manual
choice of exactly the temporary level can look identical to delayed feedback.
The gateway does not resend a restore whose outcome is unknown. If Music
Assistant never executed that restore and continues to report the temporary
level, set an exact volume via Direct Music or adjust it in Music Assistant.
Relative Direct Music requests are declined while the base is ambiguous;
with ducking configured, Direct Music volume failures do not fall back to
Hermes because it does not see the temporary-volume policy. Volume commands
issued independently in Hermes still operate on Music Assistant's current level.
The gateway attempts restoration before closing MCP on graceful shutdown.

Direct music state changes and automatic volume transactions are ordered for
the same player or overlapping group volume controls. Catalog searches and status reads can proceed independently,
and unrelated players can perform changes in parallel. The two supported MCP dialects do not
provide a common stable physical-volume identity; FastMCP `PlayerBrief`
reports group relationships but no protocol-to-volume-owner mapping. Music
Assistant itself manages [protocol linking and Universal Players](https://github.com/music-assistant/server/blob/2.10.14/music_assistant/controllers/players/README.md#protocol-linking).

Automatic ducking skips groups, known group members and ambiguous volume readings. A group's reported
level alone cannot reveal changes to individual members or guarantee restoration
of their original levels. Explicit `music_volume` level commands can still control
a group recognized through FastMCP when it exposes `volume_group_volume_set`.
Status distinguishes the user volume and temporary level when both are known,
and reports when the temporary level is still present after an unconfirmed restore.

**Listening modes and duration.** The ducking follow-up window controls the
speaker level only. The separate [Xiaozhi listening
window](#xiaozhi-listening-and-gemini-context) controls when the gateway closes
the relay session. A Gemini VAD boundary ends the user's speech turn; its
`turnComplete` ends model output, and a silent tool turn may have no Xiaozhi TTS
start/stop messages at all. The relay forwards `listen:stop` as `audio.end`;
with Gemini's automatic VAD it signals a paused stream that can resume without
reconnecting. A stop with no speech need not produce a response. An actual
client disconnect closes the voice session; Hermes background tasks survive.

- [`py-xiaozhi` reference Desktop](https://github.com/huangjunsen0406/py-xiaozhi/blob/efc81f1ca20e5c5fa293f17257995633986d5d8c/src/bootstrap/session.py):
  realtime can keep the microphone open during TTS with AEC; auto pauses it for
  playback and resumes after the local queue drains; manual listening stops on
  explicit release and does not auto-resume. The exact build installed on your
  Desktop may differ.
- [Original ESP32 firmware](https://github.com/78/xiaozhi-esp32/blob/71add1874812a780245acdae8581c1593fb6490a/main/application.cc):
  wake defaults to realtime with AEC and auto otherwise; after `tts:stop`, both
  can return to `Listening`. Manual stop can return to idle while the channel
  stays open. Use the board's normal controls to end capture or close the
  channel. The [WebSocket channel's receive-age check](https://github.com/78/xiaozhi-esp32/blob/71add1874812a780245acdae8581c1593fb6490a/main/protocols/protocol.cc#L119-L128)
  is a transport check, not a silence-to-idle timer.
- Use manual mode to measure single-turn behavior; use auto for a half-duplex
  comparison and realtime to test hands-free barge-in. Compare the same silent
  interval with music off and on, using the input activity and relay drain logs.
  External music can trigger Gemini VAD and need not be cancelled by device
  AEC. Start with `AUDIO_DUCKING_IDLE_MS=2000` and compare the logs for follow-ups
  near the boundary. Shorten it if music stays low unnecessarily between turns;
  lengthen it if the player briefly comes back up during natural pauses before
  a follow-up is detected. Leave `AUDIO_DUCKING_TIMEOUT_MS` as protection against
  lost events. Neither is a setting for how long the client shows `Listening`.

#### Xiaozhi listening and Gemini context

These settings are independent of Music Assistant and Audio Ducking. They
apply to Gemini voice connections from the existing Sunny Xiaozhi relay with
the `voice.lifecycle` patches described above. No new relay or firmware patch
is needed. Browser, ordinary Desktop/CLI connections, and relays that do not
negotiate this lifecycle keep their existing behavior.

| Setting | Default | Effect of `0` |
|---|---:|---|
| `HERMES_LIVE_XIAOZHI_LISTEN_IDLE_MS` | `20000` | Never close the voice connection for listening inactivity. |
| `HERMES_LIVE_GEMINI_CONTEXT_TTL_MS` | `300000` | Do not keep Gemini context between device connections. |

Add these lines to the gateway's managed `config.env` if overriding defaults.
Process environment variables take precedence. Check the `server` section of
`hermes-live print-config` and restart the gateway to apply changes.

```dotenv
HERMES_LIVE_XIAOZHI_LISTEN_IDLE_MS="20000"
HERMES_LIVE_GEMINI_CONTEXT_TTL_MS="300000"
```

The listening clock starts after activation with no speech, or after a
settled answer. Speech and playback suspend the idle countdown. Confirmed
requests and active Gemini responses have a separate 60-second watchdog for
missing progress; interactive Hermes work and tool execution keep their own
deadlines. With audio, timing uses PCM duration and the matching relay drain
when available, with a client playback margin. A missing drain gets at most
five additional seconds. This is an estimate; the relay cannot confirm what
came out of the speaker. Known silent tool replies can settle without TTS.
Unconfirmed voice activity gets a bounded grace period, and sustained
background noise can still be mistaken for speech. On idle or an explicit
interaction end, HLV closes the relay connection using the existing flow that
puts ESP32 back into wake-word standby.

Context retention uses Gemini Developer API Session Resumption. It enables
resumption on the eligible device connection even if the general
`GEMINI_LIVE_SESSION_RESUMPTION` setting is off. Vertex does not retain
cross-connection context. Retention requires the relay's `Authorization:
Bearer` header to match the gateway's `HERMES_LIVE_AUTH_TOKEN`; query-token
and browser-origin connections cannot use it. Treat the bearer as a
household credential: share it only with trusted clients and use separate
gateway instances for separate households. The trusted relay supplies the
device ID, and everyone using that device shares its context. This does not
perform speaker recognition.

The gateway keeps the latest usable checkpoint in memory for up to the
configured TTL, starting when the voice connection closes. A cancelled
activation or an activation with no new turn does not extend that window.
Google documents two separate limits: a [handle can be used to resume for
two hours after termination](https://ai.google.dev/gemini-api/docs/live-session#session-resumption),
and [Google can retain the Live session state, including text and audio,
for up to 24 hours](https://ai.google.dev/gemini-api/docs/zdr#customer-data-retention-and-achieving-zero-data-retention).
Expiring or clearing the gateway's handle does not delete that server-side
state. To disable Gemini resumption in both paths, set
`HERMES_LIVE_GEMINI_CONTEXT_TTL_MS="0"` and
`GEMINI_LIVE_SESSION_RESUMPTION="false"`.

If the relay
does not identify the device during startup, Gemini cannot provide or accept a
safe checkpoint, the configuration changes, the window expires, or HLV
restarts, the next Gemini conversation starts fresh. No audio is sent to
Gemini while the speaker is in wake-word standby. Accepted Hermes background
tasks continue, and pending spoken notices are eligible after the first user
turn of the next connection. A delivered, still-unread result offer can be
answered after a successful resume. For Gemini, a notice is marked announced
after a completed response with audio. A negotiated relay also uses its
playback drain when available, with a bounded estimate otherwise. This
cannot confirm what was physically heard; interrupted or unconfirmed notices
remain in the inbox and may be offered again on a later activation.

**Check on a test speaker.** Wake Sunny and ask a question with a long answer.
Confirm that the speaker stays connected through playback and a spoken
follow-up, then returns to standby roughly 20 seconds after the last reply.
Confirm that nearby speech after standby causes neither a reply nor ducking.
Wake before expiry and ask a follow-up that depends on the earlier answer;
repeat after expiry and confirm a fresh conversation. Also try barge-in, a
silent music command, and a background task that completes during standby.
Look for `Xiaozhi listening timer` and `Gemini device context` in gateway logs;
debug logging shows timer starts and cancellations.

#### Silent confirmation for music commands

Set `DIRECT_MCP_MUSIC_SILENT_SUCCESS=true`, restart the gateway and open a
new voice session. Sunny is instructed to use the direct tool without a spoken
preamble. A confirmed play, control or volume action needs no spoken
confirmation. Status questions, errors, clarification, uncertain outcomes,
Hermes handoffs and explicitly requested confirmations still get a reply.
For example, compare “Pause the music”, “Pause and tell me if it worked”,
and “Pause the music and explain what barge-in means”. Sunny should only
announce the pause result in the second case and still answer the question
in the third.

On `gemini-3.8-live` via the Gemini Developer API (`v1beta`, the SDK default),
only the three music action declarations opt into `NON_BLOCKING` for this
feature. Confirmed successes use `FunctionResponse.scheduling=SILENT`;
acceptance without an observed effect, errors and handoffs use `WHEN_IDLE`.
Other model/API combinations, including
Gemini 3.1 Flash Live Preview and Gemini 3.8 Live Extended Thinking, rely on
the system instruction and may occasionally speak despite it. The gateway
does not filter audio or change the execution mode of other tools. See
[Gemini Live tool use](https://ai.google.dev/gemini-api/docs/live-tools).
Set the flag back to `false` to restore normal success confirmations.

#### What the endpoint can do

- Both interfaces support playback controls, volume, queue status, and
  explicit replace, add, and play-next modes when the corresponding tools and
  permissions are present. FastMCP uses `queue_add_to_queue`, whose replace
  mode also needs queue deletion permission. It additionally supports queue
  transfer. Name the group to operate on its queue; targeting an individual
  member does not authorize changing the group. Music Assistant does not
  offer an atomic topology check and write over MCP.
- Search uses title, artist, album and visible edition markers. When results
  still differ materially, Sunny asks for clarification before changing the
  queue. FastMCP searches saved playlists and stations page by page within
  the operation deadline; the built-in adapter can search by name when a
  saved-playlist listing is capped. Metadata such as a track version or its
  underlying provider is not always available from the endpoint.
- An unspecified request keeps or resumes an existing queue, or tries the
  selected account's My Wave or appropriate library favorites when idle.
  FastMCP can resolve Yandex virtual playlist URIs directly and verify
  saved aliases via the playlist resource if all mappings identify the
  same account and playlist. The built-in
  endpoint needs account-specific catalog evidence or it reports that it
  cannot verify the account. MA library favorites and Yandex favorites are
  separate; the built-in endpoint can queue up to five MA favorite tracks.
- The gateway confirms effects with bounded state checks where the endpoint
  exposes the needed evidence. Neither compact queue contract reports
  elapsed position: seek and a previous-track command that only restarts
  the current item may be accepted but cannot be confirmed. MCP cannot
  confirm physical sound from a speaker.
- The gateway does not repeat a sent write or delegate it after timeout or
  loss of its confirmation. Uncertainty survives Gemini reconnects and
  separate voice connections while the gateway process lives. Check the speaker; if the effect is still
  unknown, explicitly confirm a retry or ask to move on. New free-form
  Hermes voice work is held while a write is uncertain, since it could
  repeat the same action. Already submitted background tasks continue.
  An eligible pre-write fallback holds the target while Hermes handles it;
  its receipt means the task was accepted. A locally busy command does
  not bypass the speaker's queue through Hermes.
- A failed status or queue read never creates a background task automatically.
  When fallback and the cancellable Hermes Agent turn are available, Sunny
  can ask Hermes to read the exact player or queue in the current turn.
  The gateway does not detect Hermes' Music Assistant tool availability or
  permissions; the fallback request requires a read-only source and calls for
  an unavailable result if Hermes cannot verify the status.

#### Measure real latency and token use

Set `HERMES_LIVE_LOG_LEVEL=debug` in the test gateway process environment
for both runs. Compare identical commands on the same model, speaker and
network with direct mode off and on, using fresh voice sessions with
comparable history. Record the time from the end of the user command to the
first audible playback change; report warm and cold runs separately.
Use `Direct music received`, `Direct music finished`, and
`Direct music response sent`, correlated by `sessionId` and `toolSequence`,
for measured stage times, the number of attempted `tools/list` and
`tools/call` requests (excluding handshake and notifications), fallback
outcome, and JSON response bytes (excluding Gemini's response envelope).
`Gemini Live usage` records the SDK's reported token counts in either run
when Gemini sends `usageMetadata`, including tool prompt tokens if present.
Compare matching turns; do not sum partial/repeated usage snapshots or treat
omitted counters as zero. `Gemini Live instruction setup` records the effective
prompt mode, Agent turn delivery, Direct Music and Speaker ID flags, and sizes in
Unicode characters and UTF-8 bytes for the system instruction and the compact
JSON declaration array. It does not log the instruction text or notice markers.
These setup sizes are not token counts; `Gemini Live usage` covers the session's
model input and output, not an isolated count for each setup field.

### Sunny customization

For optional local speaker attribution with CAM++, see [Sunny Speaker ID](speaker-id.md).
For live routing acceptance, see the [Russian-language Sunny test matrix](sunny-routing-acceptance.md).

The optional settings below can be stored as JSON strings in the managed config
or passed as environment variables. Existing environment variables take precedence.

| Setting | Default | Purpose |
| --- | --- | --- |
| `SUNNY_PROMPT_MODE` | `original` | Set to `custom` to enable Sunny routing and optional Gemini prompt customization. |
| `SUNNY_AGENT_TURN` | `off` | Opt into one cancellable interactive Hermes answer at a time: `bound` for selected chats only, or `hidden` to also allow a separate working chat for unbound calls. |
| `SUNNY_AGENT_TURN_DELIVERY` | `final` | Keep one final spoken answer, or opt into experimental `streaming` for sequential spoken fragments. Applies only when Agent turn is active. |
| `SUNNY_PROMPT_FILE` | unset | Optional UTF-8 instruction file in `custom` mode. Gateway routing, speech and safety rules take precedence. A configured but unreadable file fails the voice session. |
| `SUNNY_GEMINI_VOICE` | unset | Optional Gemini voice name, independent of the prompt mode. |

For example, add these lines to the managed config, substituting the absolute
path to your prompt file:

```txt
SUNNY_PROMPT_MODE="custom"
SUNNY_PROMPT_FILE="/home/example/.hermes/hermes-live/system-prompt.txt"
SUNNY_GEMINI_VOICE="Charon"
```

The prompt file is not created automatically. Set a name and language preference
that suit the installation; see the [recommended Sunny custom prompt](#recommended-sunny-custom-prompt)
for a Russian-speaking setup. There is no default preference for Russian.

Both modes keep an explicitly preferred language, or the established language of
the conversation if no preference is set. A clear request can switch it;
uncertain recognition, isolated foreign words, and a tool's output language do
not. Out-of-band announcements and local exact speech can still use their source
language. With Agent turn off, unbound `custom` conversations handle casual
dialogue, general knowledge, and simple reasoning directly. They delegate work
that can continue separately; if an interactive answer is unavailable, they can
offer background work without promising an answer in the current turn. Explicit
background requests take priority for the relevant part of a request.
Selected Hermes chats retain their existing routing. The extra prompt file and
voice setting apply only to Gemini. Set `SUNNY_PROMPT_MODE` to `original` to
restore the original prompt mode without changing the voice. Restart the gateway
service after changing configuration. The prompt file is read when each Gemini
session connects. These are model instructions, not guarantees of model behavior.
Known Gemini voices also set the assistant's grammatical agreement in both modes
(for example, Charon is masculine, and Kore and Aoede are feminine). An unknown
or unspecified voice uses neutral self-reference where possible.

The Dashboard shows an example of the base instructions for a selected chat
without Agent turn, with the notice marker redacted. It does not show the
assembled instructions for a running session.

#### Recommended Sunny custom prompt

For a Russian-speaking installation, put the following text in the user prompt
in `custom` mode. It is an optional preference for Gemini's speech and does not
replace gateway instructions or configure how Hermes stores memory.

```txt
Ты — Санни. Отвечай по-русски, пока пользователь явно не попросит ответить на другом языке; отдельное иностранное слово, сомнительная расшифровка и язык результата этого не меняют. Сохраняй названия и смысл цитат. Говори прямо и без лишних вступлений. Если ослышка или неоднозначность меняет ответ либо действие, задай один короткий уточняющий вопрос; учитывай последнюю ясную поправку.
```

#### Spoken background results

Gemini confirms accepted background work in the same reply, before answering
any separate conversational question. Ask about tasks for a brief overview of
active work and up to five recent outcomes, including any relevant Agent turn's
execution and voice status. Ask for older tasks to see more of the retained
history.

Gemini offers to read substantive background results once the conversation has
gone quiet. “Yes” or “later” must identify one outstanding offer; dismissing an
offer does not discard the result. For older or ambiguous results, ask by
task name or check the task inbox. Short confirmations of simple actions and
failures are announced without a follow-up question. When submitting a task,
ask to hear its result automatically or to skip the spoken notification if
preferred. That preference stays with the task after reconnecting; silent
tasks still appear in the inbox.

Gateway handoff and completion of the Gemini speech turn are tracked separately.
If a result offer is interrupted, the same client session can repeat it once
after the conversation goes quiet. Each offer has its own repeat limit.
Accepting, dismissing, or fetching that exact result removes the repeat.
A voice disconnect drops the pending repeat; the
retained result remains in the inbox. A Gemini turn boundary does not confirm
that Xiaozhi played the audio.
An injected Gemini notification can acknowledge itself and read its exact
automatic result. Other tools require a new provider-confirmed speech boundary
or a new submitted text message, even if the notification has finished speaking.

#### Pilot interactive Hermes turns

The pilot needs protocol v6, Gemini Developer API with non-blocking Live
function support, and Hermes HTTP session-chat SSE and run-stop support. The
Sunny research used `gemini-3.8-live` and
Hermes 0.22.5. With Agent turn active, Gemini answers general-knowledge
questions and follow-ups directly when it has the necessary knowledge and
context. It delegates interactive requests that need Hermes, such as current
information, verification, personal memory, research, or technical diagnostics.
It uses background tasks for
explicit background requests, independent assignments, and substantial standalone
deliverables that do not require ongoing conversation. Tools, complexity, and
duration alone do not make a request a background task. Gemini is instructed to say
one short, request-specific acknowledgement while the non-blocking call is
pending. With the default `final` delivery it then speaks the final answer
automatically. Blocking Live function calls cannot talk while waiting. A client `response.cancel`, provider-reported
interruption, new delegated turn, or disconnect stops the interactive run
without stopping background tasks. Automatic Gemini speech detection does not
always report a barge-in. If Hermes does not confirm cessation, further
interactive turns on that voice connection are blocked.

Ask for the current or most recent Agent request to get separate Hermes
execution and voice delivery states. A completed run can have an interrupted
answer. The status tool does not cancel work, but asking aloud may itself
interrupt the active request before Gemini knows what the question is about.
Sunny can continue a confirmed cancelled request in the background after an
explicit request or agreement, only if no dispatch attempt was made; the gateway
reuses the original assignment. If it may have already been sent, check its
effects before asking for new work.
This starts a new task, and does not resume the old process mid-execution.
Gemini interprets spoken consent and task references; this is not a
client-confirmed authorization mechanism.

For diagnostics, set `HERMES_LIVE_TRACE_TASK_LIFECYCLE=true` in the gateway
environment or managed config. The opt-in info logs contain tool names, gateway
correlation IDs, tool response handoffs, task states, per-offer notification
phases, and input queue counters and recovery state on backpressure. They omit
raw arguments, results, transcripts, audio and credentials.

Use `bound` to write to an ordinary selected chat. Keep the pilot off for Hermes'
canonical Bot Chat: when its live owner takes over an HTTP turn, that stream
does not expose a stoppable API run. Opt into `hidden` only if retaining a
second physical session per unbound call is acceptable. It is created at the
first delegation for the configured default identity, hidden before sending
content, and retained in Hermes after disconnect. If separate voice-history
import is enabled, that archive continues to contain only transcribed speech;
the working chat contains the delegated request, a bounded window of recent
transcript as quoted context when available, and Hermes' own answer. No extra
model assembles the context. Hermes' native `prompt.submit` supports
`surface: "voice-live"` and `voice_context` in gateway RPC; its HTTP session-chat
endpoint lacks that sidecar. The pilot uses the existing authenticated HTTP API
and the same per-request voice instructions as saved chats.

`hidden` controls ordinary session listing; it is not an access, search, memory,
or retention policy. In the tested Hermes revision, session-search discovery
filters by source, so content from an HTTP-created hidden working chat can still
be found. Its turns also use Hermes' normal configured memory provider and may
affect later recall. Use `SUNNY_AGENT_TURN=off` and reconnect after restarting
the gateway to restore previous routing. Previously saved Hermes sessions are
not deleted by Live Voice.

#### Stream Agent turn speech through Gemini Live

On a test gateway, add `SUNNY_AGENT_TURN_DELIVERY="streaming"` to its managed
`config.env` (or set it in the gateway process environment). Keep
`SUNNY_AGENT_TURN="bound"` for an ordinary saved Dashboard chat, or use `"hidden"`
for an unbound Xiaozhi Desktop connection under the default identity. Restart
the **test** gateway and reconnect. This requires protocol v6, the Hermes
session-chat streaming capability, and a Gemini Developer API Live model with
non-blocking tool responses. The model used in the research was
`gemini-3.8-live` with `@google/genai` 2.28.0. Select it with
`GEMINI_MODEL="gemini-3.8-live"` if it is available to your test account. To roll
back delivery, remove the delivery setting or set it to `"final"`, then restart
and reconnect. Use `SUNNY_AGENT_TURN="off"` to disable Agent turn routing entirely.

Gemini acknowledges the request once. Sunny groups complete Hermes answer
sentences and sends one block at a time. If Hermes finishes before any content
is sent, Sunny can speak the confirmed answer in one block. After a block has
been sent, Sunny sends only a matching final answer's unsent suffix. A rewritten
prefix, an interrupted stream, or an uncertain speech delivery can leave the
spoken answer incomplete; Sunny does not replay it. The text buffer is bounded
to 16,000 characters; ask for a concise spoken answer.

When a streaming turn is interrupted, the gateway drops its remaining speech
and tries to close the tool call silently. Gemini does not expose a generation
ID on incoming audio or a way to retract an accepted tool result. Once a
fragment has been submitted, or if Gemini has not finished its initial
acknowledgement, the gateway replaces the Gemini connection inside the same
client session. It
does not wait for Gemini's old turn or for Hermes to confirm the stop.
For a Gemini-detected voice interruption, the new connection receives up to
1.5 seconds of recent microphone input from memory, then new audio. A fresh
Gemini connection loses its Live conversation context; the client connection,
Hermes chat, and background task inbox remain in place. If Gemini misses the
utterance or reconnection fails, repeat the request (reconnect the client if
it was disconnected). If Hermes does not confirm stopping, only further Agent
turns are blocked for the current client session.

The gateway waits for Gemini's turn boundary and estimates the remaining PCM
playback using sample counts and a short margin. Protocol v6 has no client
playback acknowledgement, so this cannot account for every device's buffering.
Xiaozhi Desktop must stop local playback on interruption and clear buffered
audio on `response.cancelled`; the Dashboard browser client already clears its
buffer on that message. Gemini's automatic activity detection can miss a
barge-in, so test the client's explicit cancellation as well. Background task
events and state remain available during speech; only announcements are deferred.
Only Gemini output transcription is used for the voice archive. Some Hermes
backends can label assistant text as interim only *after* emitting it as a
delta; Sunny drops pending text when that happens, but cannot retract a block
already spoken.

**Manual check with Xiaozhi Desktop (test gateway only):**

1. Connect Xiaozhi to the test gateway using its existing protocol-v6 profile
   and keep microphone capture active. Say: «Вспомни наш разговор. Дай три
   коротких совета по теме отдельными предложениями, без вступления». Listen
   for one acknowledgement, then ordered sentences with no repeated final
   answer. Repeat with `final` as a control. To compare latency, record when
   the first substantive audio is actually heard; gateway `response.completed`
   alone is not a playback measurement.
2. While the first sentence is playing, interrupt with a follow-up or use the
   client's stop-playback action that sends `response.cancel`. Verify old audio
   stops, queued sentences do not resume, and the follow-up can use the same
   Hermes chat. Repeat during the acknowledgement and after the first sentence.
3. Start a separate background task and make a conversational request before
   it finishes. Verify its inbox state updates immediately and its spoken offer
   waits for the conversation. Repeat the interruption; the background task
   must still finish. If voice-history import is enabled, disconnect and confirm
   the archive contains the Gemini transcript without a second copy of the
   Hermes answer. Repeat the cancellation in a saved Dashboard chat.

Run the local automated gate with `npm run verify`; it uses fixtures and does
not measure Xiaozhi's speaker or exercise the live Gemini API.

#### Manage Sunny from Dashboard

On a trusted Hermes Dashboard that shares the local managed Gemini gateway,
set `HERMES_LIVE_DASHBOARD_SUNNY_CLI` in the **Dashboard process environment**
to the absolute path of this fork's `hermes-live` executable and restart
Dashboard. Leave it unset on shared installations: authenticated Dashboard
users who can access the plugin can edit the gateway-wide settings when enabled.
No new privileges are needed. The Dashboard and the managed user service must
run as the same OS user and use the same `HERMES_HOME` and managed config path.
In a proxied installation, the Dashboard request must retain its original
scheme and host for saves to pass the same-origin check.

In **Chat → Live Voice → Настройки Sunny**, select a voice, listen to a Google
demo, or edit the additional instruction. The panel also shows the complete
original instruction for a saved chat in English and Russian. Demos are loaded
from Firebase only when requested and do not open a Gemini session.

Saving an edited instruction stores it as `SUNNY_PROMPT_TEXT` in the managed
config, together with the voice and mode. The text takes precedence over
`SUNNY_PROMPT_FILE`, even when empty. Saving the voice or mode alone leaves an
existing file-based instruction in place; remove `SUNNY_PROMPT_TEXT` to return
to the file. Process environment overrides still take priority.
The editor shows the existing file's contents when the file belongs to the
Dashboard user and fits the editor limit. Editing the text does not modify the
source file.

**Сохранить** leaves the current session and gateway running.
**Сохранить и перезапустить шлюз** first saves, then restarts the running
managed user service after confirmation. Reconnect voice afterward; Hermes
background tasks stay with Hermes. If restart cannot be confirmed, the saved
values are retained. Restart requires access to the user service manager; on
Linux, Dashboard must be able to reach the same user's systemd session.

`HERMES_HOME` defaults to `~/.hermes`; named Hermes profiles therefore keep their plugin and Live Voice config together. Setup and the Dashboard plugin share the resolved managed file automatically. If `8788` belongs to another local service, setup selects and saves a free port. An explicitly configured port is never changed silently.

## Service lifecycle

```sh
hermes-live service status
hermes-live service restart
hermes-live service logs
hermes-live service stop
hermes-live service start
hermes-live service uninstall
```

After updating the npm package, reconcile the installed files:

```sh
npm install --global hermes-live-voice@latest
hermes-live upgrade
```

The upgrade command keeps the existing provider settings and credentials. It replaces the bundled plugin, checks both runtimes, and refreshes the service definitions. Use `hermes-live setup` when you want to change providers.

## Source development

```sh
git clone https://github.com/bielcarpi/hermes-live-voice.git
cd hermes-live-voice
npm ci
HERMES_LIVE_PROVIDER=mock HERMES_AGENT_API_SERVER_KEY=... npm run dev
```

Run `npm run verify` before opening a pull request. The mock provider proves deterministic gateway behavior but not a microphone, model access, or a real provider session.

## Docker

The image contains the Node gateway, not Python models. Point it at Gemini/OpenAI or a separately managed Hugging Face endpoint:

```sh
OPENAI_API_KEY=... \
HERMES_AGENT_API_SERVER_KEY=... \
HERMES_LIVE_AUTH_TOKEN=replace-with-a-long-random-value \
docker compose -f examples/docker-compose.yml up --build
```

The example binds the host port to loopback, drops Linux capabilities, uses a read-only root filesystem, and persists task state on a dedicated volume. To reach local voice on the host, bind speech-to-speech only to a trusted interface and set `HERMES_LIVE_PROVIDER=local`; the compose file uses `host.docker.internal:8765` with the explicit private-network opt-in.

## Automation

```sh
hermes-live setup --provider local --non-interactive --json
```

For a config-only or remote deployment, provide `HERMES_AGENT_API_SERVER_KEY` and add `--no-service`. Useful layout flags are `--hermes-url`, `--config`, `--plugins-dir`, `--hermes-command`, `--no-enable`, and `--no-service`.
