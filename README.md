<p align="center">
  <img src="icon.png" alt="Olanga" width="112" height="112">
</p>

<h1 align="center">Olanga</h1>

<p align="center"><strong>An open-source voice assistant for Windows.</strong></p>

<p align="center">
  <strong><a href="https://firestar3.github.io/Olanga-Desktop-Agent/">Olanga website</a></strong>
  · <a href="https://github.com/firestar3/Olanga-Desktop-Agent/releases/latest">Download for Windows</a>
  · <a href="https://firestar3.github.io/Olanga-Desktop-Agent/#productfilm">Watch the film</a>
  · <a href="https://firestar3.github.io/Olanga-Desktop-Agent/docs.html">Docs</a>
</p>

Say **“Open Chrome, then move Chrome to the left.”** Olanga opens the browser, arranges its window and reports how each step went. You can also type commands on Home. Everyday app, volume, timer and checklist commands run locally. Add Gemini to ask about an error on your screen or review a proposed edit.

**Olanga 1.7.1** lets you review English dictation on your PC, copy the text to your clipboard and choose when the microphone opens. When you mute spoken replies, you can read and answer Olanga beside the corner orb. [What’s new](https://firestar3.github.io/Olanga-Desktop-Agent/whats-new.html) · [Release notes](docs/releases/1.7.1.md)

## See it in action

[![Watch the two-minute Olanga product film](sites/olanga-web/dist/assets/product-tour-poster.jpg)](https://firestar3.github.io/Olanga-Desktop-Agent/#productfilm)

Watch a Focus routine start a countdown, see Olanga recall a preference, and follow a screen edit up to the approval step. The film uses the 1.6.5 preview interface with sample data, simulated external services and edited timing. The player includes chapters, English captions and a transcript. [Watch the two-minute film](https://firestar3.github.io/Olanga-Desktop-Agent/#productfilm)

## Get started

1. [Download Olanga for Windows 10 or 11 (x64)](https://github.com/firestar3/Olanga-Desktop-Agent/releases/latest). Under **Assets**, choose the Windows `.exe` installer, run it and open Olanga. The release lists the installer’s signing status and includes a `SHA256SUMS` file.
2. Select **Use local commands without a key**. On Home, type **“Set a timer for 25 minutes called Focus”** and press **Enter**. You’ll see Focus counting down under **Timers**.
3. Type **“Cancel the Focus timer”** to clear it. To try a spoken request, choose **On-device commands (English)** under **Settings → Core settings → Speech recognition**. [First-command walkthrough](https://firestar3.github.io/Olanga-Desktop-Agent/docs.html#first-command) · [Voice setup](https://firestar3.github.io/Olanga-Desktop-Agent/docs.html#try-by-voice)

Voice input needs a microphone. For cloud transcription, conversation or screen assistance, add your Gemini key in **Core settings**. Cloud features require internet access and available provider quota. Olanga uses the built-in Windows voice by default. Optional NVIDIA Magpie voices use a separate key. [Get a Gemini key](https://aistudio.google.com/apikey) · [Get an NVIDIA key](https://build.nvidia.com/settings/api-keys)

## Choose when Olanga listens

- **Hands-free.** Say “Hey Olanga,” pause briefly, then make your request. The default wake phrases include “hey” on its own, so a similar sound can start a recording. If Olanga hears a possible “don’t” during the greeting but misses it in the on-device command, it can ask you to repeat the request.
- **Push-to-talk only.** Turn this on in **Settings → User preferences → Shortcuts & startup**. Select **Talk** on Home or use your shortcut. Olanga closes the microphone between requests. Live conversation and the microphone check open it while you use them. The first request may take longer while the local speech model loads.
- **Pause before sending.** In **Settings → User preferences**, choose **Standard** (1.5 seconds), **Quick** (1 second) or **Fast** (0.7 seconds). Short pauses can cut off a thought.
- **Interrupt a reply.** Enable **Interrupt a reply by saying “Hey Olanga”**. Say the full name, pause briefly, then give your next request. You can also use the talk shortcut.

On-device commands open for review by default. To run requests such as “Open Notepad” or “Pause Spotify” immediately, enable **Skip review for simple push-to-talk commands** in **Core settings**. Speech can be misheard. In on-device mode, wake-word requests, dictation, volume changes and speech recovered from a very quiet microphone still require review.

## Dictate, edit and copy

1. Choose **On-device dictation (English, experimental)** under **Settings → Core settings → Speech recognition**. Try “Good afternoon, could we meet by the front gate?” Watch the words appear on Home as you speak. Olanga can boost quieter speech locally when your voice fades over a fan.
2. When you finish, pause or select **Review** on Home. You can also press your talk shortcut. Check names, numbers and punctuation. When available, **Check** selects a word Olanga was less sure about. Correct it and use **Check** again to move to the next one.
3. Try **Format text** or **Preview commas** when offered. **Undo formatting** returns to the wording you had before the preview. For a suggested correction such as “Raise the volume to 75%,” **Restore original wording** brings back the words you dictated.
4. **Copy text** puts the displayed text on the Windows clipboard without sending a request. Choose **Send request** only if you want Olanga to act on it. While you’re composing text or have unsent edits, a wake phrase can’t replace them and your talk shortcut brings the review back into view.

## Everyday requests

| Try saying | What happens |
| --- | --- |
| “Play Spotify and raise the volume to 75%.” | Opens Spotify if needed, attempts playback, sets Windows volume and reports the result of each action. |
| “Play my liked songs on Spotify.” | Opens your Liked Songs collection and checks playback. |
| “Pause it.” / “What’s playing?” | Uses recent Spotify context to control playback or check the current track. |
| “Open Chrome, then move Chrome to the left.” | Opens and arranges a supported app window, checking each step. |
| “Set a timer for 25 minutes called Focus.” | Starts a named timer that keeps its saved deadline across restarts. |
| “Add buy milk to my tasks.” | Adds a checklist item. Ask to complete it or read your tasks later. |
| “Remind me to call Mom in 20 minutes.” | Saves a local reminder. Olanga must be running to alert you. |
| “Brief me.” | Reads the time, tasks and upcoming reminders, with headlines and weather when available. |
| “Explain the error on my screen.” | Lets you select the area to share with Gemini for troubleshooting. |

Try **“Open Chrome and Notepad side by side.”** Supported compound requests run in order. For a list of five to twelve supported local steps, review the list and deselect anything you want to skip. You can run it once without saving a routine. Press **Escape** in Olanga to cancel remaining work. Actions already sent to Windows can still finish.

- **Volume.** “Lower the volume by fifteen percent” subtracts 15 points from the Windows level and leaves a muted speaker muted. “Lower the volume to fifteen percent” sets it to 15%. Say “Turn the sound back on” to unmute without choosing a new level.
- **Browser.** Try “Open Gmail and Google Docs in Chrome” or “Search YouTube for pasta dough.” After opening a single page, say “Try Edge instead” within a minute. Olanga repeats just that navigation, even if you also started a timer.
- **Timers.** Say “Pause Focus” or “Add two minutes to my timer.” Both **Clear timers** on Home and “Cancel all timers” leave alarms and reminders alone.
- **Tasks.** Say “Add a task to return my books tomorrow.” Ask “What’s due tomorrow?” If Olanga lists several tasks, say “Mark the second one done.” If the list changes or a minute passes, ask for it again.

## Memory that follows the conversation

Tell Olanga “I live in Seattle” or “I prefer concise answers,” and it can remember those details without asking you to fill in a profile. Olanga shows what it learned and offers **Undo**. Saved facts and recent conversation help it answer follow-up questions.

Ask **“What do you remember about me?”**, **“What memories did you use?”** or **“Stop learning.”** Review, edit or delete saved memories in Workspace. Learning and using existing memories have separate controls. Explicitly saved memories are protected from silent replacement.

**“Forget where I live”** removes your saved city and keeps your other preferences. If your city is part of a longer note, you can edit that note in Workspace or give Olanga its exact text to remove the whole note.

Olanga stores supported personal details locally. Learning never trains a model or grants permission to act. Relevant enabled memories can accompany Gemini requests. Recent conversation expires automatically, while saved memories remain until you remove them.

## Your work, ready to resume

Open **Workspace** from the top bar to find the tools you use throughout the day.

- **Routines.** Say “Create a routine called Focus” to open its editor, then save the commands you want. “Run routine Focus” opens a step-by-step review by default. For an eligible routine, choose **Run when I ask** in **Workspace → Routines**, check the steps and choose **Allow direct runs**. Select **Always review** to turn it off. Editing or restoring a routine resets this permission.
- **Named workspaces.** Combine a saved app layout, project, browser or editor session and optional routine. Preview a workspace before resuming it, with a result for each part.
- **Files and projects.** Preview file renames and moves before applying them. Search a selected project locally, then review source excerpts before asking Gemini about them.
- **Notes, tasks and News.** Keep notes with version history, manage your checklist and read a topic-based news digest with publishers, dates and source links. You can read headlines without a Gemini key. Enable Notepad and News in User preferences.
- **Schedules and backups.** Set one-time, daily or weekly reminders. Export supported personal content and review what a restore will replace. Imported timers stay paused and schedules disabled until you resume them.

Pin a timer under **Settings → User preferences → Timer card**. See the next timer beside the corner orb, expand up to five timers, or tuck the card away with its handle. Timers and live scores share one card position with a switch between them. The orb's temporary hide controls apply to both, and the timer card disappears when the last timer is dismissed.

Optional [browser and editor companions](extensions/README.md) connect selected tabs, documents and text to these workflows. [Phone remote](docs/PHONE_REMOTE.md), local model connections and reviewed MCP calls are available in Work tools when you need them.

## Help with what’s on your screen

**Read or explain a selection.** Ask “What does the error on my screen say?” or “Summarize this screenshot.” For troubleshooting, try “Explain this error on my screen.” Approve the prompt and select the area to share with Gemini. Windows Snipping Tool also puts the image on your clipboard.

**Edit a supported app.** Choose **Desktop task** below the command box. The edit region limits where Olanga can act. When you approve capture, Gemini receives a screenshot of the entire primary display.

1. Approve the screen capture and inspect the proposed target.
2. Review the action plan and confirm the Windows input before it runs.
3. See the result and what Olanga could verify from a fresh capture.

Supported input includes clicks, typing, scrolling and bounded keyboard shortcuts. Some full-field text replacements offer **Before**, **After** and a checked **Undo text edit**. Other edits may not have undo. Verification checks the visible result. You’ll still need to compile or test edited code separately.

Screen tasks are limited to supported, accessible controls on the primary display. Elevated windows and terminal automation are unsupported. The [architecture guide](docs/ARCHITECTURE.md) explains the review, scope and cancellation rules.

## Local commands, fewer waits

Olanga recognizes common app, music, volume, timer, memory and checklist requests on your PC. It can show each action’s result while the spoken reply is still playing. Questions outside the local command set can use Gemini. The local speech engine now needs less CPU time to recognize the wake phrase. For timings on your own PC, open **Workspace → Diagnostics**. [Performance measurements and test coverage](docs/VALIDATION.md)

## Live scores and Spotify

Choose from all 30 NBA teams, with Golden State selected initially. The floating score card appears during a live game, checks ESPN about every 15 seconds and shows when updates are delayed. Its grip tucks the card into a slim strip while scores keep updating. When you enter Olanga, the floating card and orb make way for Home’s score and Spotify cards.

Enable scores in **Settings → User preferences → Live scores**. ESPN updates can lag the broadcast. Ask “How are the Warriors doing?” and follow up with “Open that box score.” You can also say “Use Chrome to open the Warriors box score on ESPN.” These requests can contact ESPN even when the live score card is off.

Sign in to the Spotify desktop app. Select **Play** on Home to start Spotify. If the queue is empty, choose a track in the desktop app. The Home card reads the current track from Spotify’s Windows media session. Try “Play the next track on Spotify” or “Play One by U2 on Spotify at 30% volume.” Check names in the transcript before sending a voice request. Library and playlist selection currently depend on English accessibility labels.

## Make Olanga yours

**User preferences** contains conversation style, accents, contrast, orb glow, reduced motion, startup and shortcuts. **Core settings** keeps provider keys, speech recognition, microphone selection and guided audio checks together. **Privacy** links to memory, activity and diagnostic controls.

The corner orb has five customizable shortcuts. Enable **Corner status light → All Lights** to keep it visible while idle. Purple means idle, green means listening, orange means working and blue means speaking.

Mute spoken replies on Home and switch to another app. You can read and answer Olanga beside the orb or press **Esc** to dismiss the reply. For requests you start there, **Stop request** cancels remaining steps. Before sharing your screen, consider turning off **Show replies when speech is muted** under **Settings → User preferences → Corner status light**.

Moving the pointer onto the bottom Windows taskbar hides the corner orb and its timer or score card. Move the pointer off the taskbar and the controls return without taking focus from your app.

Closing the window keeps Olanga running in the tray. Choose **Quit** from its tray menu to exit. Timers and reminders cannot alert while the app is closed or Windows is asleep.

## Updates, when you choose

Go to **Workspace → Apps & updates**, select **Check for updates**, then **Download update**. Once the installer is verified, choose **Install & restart** to update the existing installation and retain your saved data.

If your installed version only offers a release-page link, use the [latest Windows installer](https://github.com/firestar3/Olanga-Desktop-Agent/releases/latest). To uninstall, search the Windows Start menu for **Add or remove programs**, find **Olanga**, and choose **Uninstall**. The privacy notice explains how to remove saved local data separately.

## Privacy

Wake-word detection and on-device transcription run locally. Idle microphone audio is not streamed to an AI provider. Activated cloud speech requests go to Gemini. Questions you send can include reviewed text, relevant conversation and enabled memories. Screen assistance shares the images you approve. Magpie sends reply text to NVIDIA when selected.

API keys use Windows-backed encryption. Notes, memories, routines and other saved content stay in the local profile. Olanga leaves most of that content unencrypted. There is no automatic analytics or crash-report upload. Optional diagnostics stay local unless you export and share them.

Read the [privacy notice](PRIVACY.md) for the data each feature shares, storage limits, provider policies and deletion controls. Do not post API keys, private screenshots or profile files in public issues.

## Run from source

To run Olanga from source, use Windows and Node.js **22.12 or later**.

```powershell
git clone https://github.com/firestar3/Olanga-Desktop-Agent.git
cd Olanga-Desktop-Agent
npm ci
npm start
```

Run the static checks and unit tests from the project directory.

```powershell
npm run check
npm test
```

To try a local Windows preview with its own settings, run `npm run pack:preview` and `npm run verify:preview`. Launch `build\preview\win-unpacked\Olanga.exe`. Keep the folder together. This build uses the `olanga-control-preview` profile, with startup registration and update installation disabled.

The [validation guide](docs/VALIDATION.md) explains the separate renderer, voice and native checks, including those that interact with real apps. The [architecture guide](docs/ARCHITECTURE.md) covers the Electron app, local command path and integrations. Build instructions are in [Releasing](docs/RELEASING.md).

## Troubleshooting

If Olanga can’t hear you, open **Settings → Core settings → Audio setup** and select **Check a spoken phrase**. In push-to-talk only mode, this opens the microphone temporarily. The input meter can stay still between requests.

For Spotify or Gemini problems, the [troubleshooting guide](https://firestar3.github.io/Olanga-Desktop-Agent/docs.html#troubleshooting) gives you checks you can run inside the app. If you [report a bug](https://github.com/firestar3/Olanga-Desktop-Agent/issues/new), include your Olanga and Windows versions, the request and the reply or error. Remove private details first.

---

[Release notes](docs/releases/1.7.1.md) · [Privacy](PRIVACY.md) · [Architecture](docs/ARCHITECTURE.md) · [Validation](docs/VALIDATION.md) · [MIT license](LICENSE)
