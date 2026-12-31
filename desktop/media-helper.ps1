param([switch]$CheckVolumeInterop)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
# Development builds and a failed native startup share the packaged worker's
# Core Audio implementation. Never compile it for ordinary player requests.
function Initialize-VolumeInterop {
    Add-Type -Path (Join-Path $PSScriptRoot 'system-audio.cs')
}
if ($CheckVolumeInterop) { Initialize-VolumeInterop; return }
$manager = $null
$asTask = $null

function Initialize-MediaRuntime {
    if ($script:asTask) { return }
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
    $null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType = WindowsRuntime]
    $script:asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
}

function Await-Media($Operation, [Type]$ResultType, [int]$TimeoutMs = 3500) {
    $task = $asTask.MakeGenericMethod($ResultType).Invoke($null, @($Operation))
    if (-not $task.Wait([Math]::Min(3500, [Math]::Max(1, $TimeoutMs)))) { throw 'Windows media control timed out.' }
    return $task.Result
}

function Get-MediaSession([bool]$SpotifyOnly) {
    Initialize-MediaRuntime
    if (-not $script:manager) {
        $script:manager = Await-Media ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
    }
    if ($SpotifyOnly) {
        return $script:manager.GetSessions() | Where-Object { $_.SourceAppUserModelId -match '^(?:Spotify\.exe|Spotify(?:AB)?\.SpotifyMusic_[^!]+!Spotify)$' } | Select-Object -First 1
    }
    return $script:manager.GetCurrentSession()
}

function Get-MediaState($Session, [int]$TimeoutMs = 3500) {
    if (-not $Session) { return @{ status = 'Closed'; title = ''; artist = '' } }
    $properties = Await-Media ($Session.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties]) $TimeoutMs
    return @{ status = [string]$Session.GetPlaybackInfo().PlaybackStatus; title = [string]$properties.Title; artist = [string]$properties.Artist }
}

function Get-SpotifyRoot {
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    $process = Get-Process -Name Spotify -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    if ($process) { return [System.Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle) }
    return $null
}

function Open-Spotify {
    $script:mediaDispatched = $true
    Start-Process -FilePath 'spotify:' | Out-Null
    $deadline = [DateTime]::UtcNow.AddSeconds(12)
    do {
        $window = Get-Process -Name Spotify -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
        if ($window) { return @{ ok = $true; verified = $true; message = 'Spotify is open.'; source = 'spotify'; processId = $window.Id } }
        Start-Sleep -Milliseconds 150
    } while ([DateTime]::UtcNow -lt $deadline)
    return @{ ok = $false; verified = $false; dispatched = $true; message = 'I sent the launch request, but Spotify did not show a window. Check that it is installed and can open.' }
}

function Wait-SpotifySession([int]$TimeoutMs = 5000) {
    $deadline = [DateTime]::UtcNow.AddMilliseconds([Math]::Max(1, [Math]::Min(5000, $TimeoutMs)))
    $playInvoked = $false
    do {
        $session = Get-MediaSession $true
        if ($session) { return @{ session = $session; playInvoked = $playInvoked } }
        if (-not $playInvoked) {
            # Spotify can expose its media session only after its first Play.
            # Never choose a named search result or guess among Play buttons.
            $control = $null
            try {
                $root = Get-SpotifyRoot
                $candidates = @(Get-SpotifyButtons $root | Where-Object { $_.Current.Name -eq 'Play' })
                if ($candidates.Count -gt 1) { return @{ session = $null; playInvoked = $false; ambiguous = $true } }
                if ($candidates.Count -eq 1) {
                    $identity = [string]::Join(',', $candidates[0].GetRuntimeId())
                    $freshRoot = Get-SpotifyRoot
                    $fresh = @(Get-SpotifyButtons $freshRoot | Where-Object { $_.Current.Name -eq 'Play' })
                    if ($fresh.Count -eq 1 -and $identity -and $identity -eq [string]::Join(',', $fresh[0].GetRuntimeId())) { $control = $fresh[0] }
                }
            } catch { $control = $null } # A changing UI is re-observed before any action.
            if ($control) {
                # The accessibility lookup can outlast session startup. An
                # observed session always takes precedence over its Play button.
                $session = Get-MediaSession $true
                if ($session) { return @{ session = $session; playInvoked = $false } }
                # Do not retry this invocation, even if playback readback fails.
                $playInvoked = $true
                Invoke-SpotifyControl $control
            }
        }
        Start-Sleep -Milliseconds 150
    } while ([DateTime]::UtcNow -lt $deadline)
    return @{ session = $null; playInvoked = $playInvoked }
}

function Invoke-VolumeRequest($Request) {
    $relative = $Request.action -in @('VOLUME_RAISE_BY', 'VOLUME_LOWER_BY')
    if ($relative -and (($Request.level -isnot [int] -and $Request.level -isnot [long]) -or $Request.level -lt 1 -or $Request.level -gt 100)) {
        throw 'A whole adjustment from 1 to 100 is required.'
    }
    if (-not ('OlangaSystemAudio' -as [type])) { Initialize-VolumeInterop }
    $audio = [OlangaSystemAudio]::new()
    try {
        $before = $audio.Read()
        if ($Request.action -eq 'VOLUME_STATUS') {
            $message = 'System volume is ' + $before.Level + '%.'
            if ($before.Muted) { $message += ' Muted.' }
            return @{ ok = $true; verified = $true; message = $message; volume = $before.Level; muted = $before.Muted; source = 'system' }
        }
        $target = $before.Level
        $muted = $before.Muted
        switch ($Request.action) {
            'VOLUME_SET' { if ($null -eq $Request.level) { throw 'A volume percentage is required.' }; $target = [double]$Request.level }
            'VOLUME_UP' { $target = [Math]::Min(100, $before.Level + 10) }
            'VOLUME_DOWN' { $target = [Math]::Max(0, $before.Level - 10) }
            'VOLUME_RAISE_BY' { $target = [Math]::Min(100.0, $before.Level + [double]$Request.level) }
            'VOLUME_LOWER_BY' { $target = [Math]::Max(0.0, $before.Level - [double]$Request.level) }
            'VOLUME_MUTE' { $muted = -not $before.Muted }
            'VOLUME_MUTE_ON' { $muted = $true }
            'VOLUME_MUTE_OFF' { $muted = $false }
            default { throw 'Unsupported volume command.' }
        }
        $muteAction = $Request.action -in @('VOLUME_MUTE', 'VOLUME_MUTE_ON', 'VOLUME_MUTE_OFF')
        $script:mediaDispatched = $true
        if ($muteAction) { $audio.SetMuted($muted) }
        elseif ($relative) { $audio.SetLevel($target, $false) }
        else { $audio.SetLevel($target); if ($target -gt 0) { $muted = $false } }
        $deadline = [DateTime]::UtcNow.AddSeconds(2)
        do {
            $after = $audio.Read()
            if ([Math]::Abs($after.Level - $target) -le 0.5 -and $after.Muted -eq $muted) {
                $message = 'System volume is ' + $after.Level + '%.'
                if ($muteAction) { if ($after.Muted) { $message = 'System audio is muted.' } else { $message = 'System audio is unmuted.' } }
                elseif ($after.Muted) { $message += ' Muted.' }
                return @{ ok = $true; verified = $true; message = $message; volume = $after.Level; muted = $after.Muted; source = 'system' }
            }
            Start-Sleep -Milliseconds 80
        } while ([DateTime]::UtcNow -lt $deadline)
        $message = 'Windows did not confirm the requested volume. It reports ' + $after.Level + '%.'
        if ($muteAction) { $message = 'Windows did not confirm the requested mute state.' }
        return @{ ok = $false; verified = $false; dispatched = $true; message = $message; volume = $after.Level; muted = $after.Muted; source = 'system' }
    } finally { $audio.Dispose() }
}

function Get-SpotifyButtons($Root) {
    if (-not $Root) { return @() }
    $condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
    return @($Root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition) | Where-Object { -not $_.Current.IsOffscreen -and $_.Current.IsEnabled })
}

function Invoke-SpotifyControl($Control) {
    $pattern = $null
    $script:mediaDispatched = $true
    if ($Control.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { $pattern.Invoke(); return }
    if ($Control.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) { $pattern.Select(); return }
    throw 'Spotify did not expose an accessible action for that item.'
}

# Spotify may change the button before Windows publishes the new title. Match
# complete names, including a requested artist. "One" must not match "One More".
function Get-TrackName([string]$Value) {
    if ([string]::IsNullOrWhiteSpace($Value)) { return '' }
    $value = $Value.Normalize([Text.NormalizationForm]::FormD) -replace '\p{Mn}', ''
    $value = $value -replace '[\u2018\u2019]', "'" -replace '[\u2010-\u2015]', '-'
    return ($value -replace '\s+', ' ').Trim()
}

function Test-SpotifySong($State, [string]$Target) {
    if (-not $State -or [string]::IsNullOrWhiteSpace($State.title)) { return $false }
    $title = Get-TrackName $State.title
    $wanted = Get-TrackName $Target
    if (-not $title -or -not $wanted) { return $false }
    if ($wanted -eq $title) { return $true }
    $artist = Get-TrackName $State.artist
    return ($artist -and $wanted -eq "$title by $artist")
}

function New-SongReceipt($State, [string]$Target, [bool]$Dispatched = $false) {
    if (-not $State -or $State.status -ne 'Playing' -or -not (Test-SpotifySong $State $Target)) {
        return @{ ok = $false; verified = $false; dispatched = $Dispatched; source = 'spotify'; message = "Spotify opened, but I couldn't confirm that $Target is playing." }
    }
    $name = $State.title
    if ($State.artist) { $name += ' by ' + $State.artist }
    return @{ ok = $true; verified = $true; status = $State.status; title = $State.title; artist = $State.artist; source = 'spotify'; message = "Playing $name." }
}

function Wait-Playback([bool]$SpotifyOnly, [string]$Expected, [string]$PreviousTitle = '', $Session = $null, [string]$PreviousArtist = '', [int]$TimeoutMs = 4000, [string]$Song = '') {
    $deadline = [DateTime]::UtcNow.AddMilliseconds([Math]::Max(1, [Math]::Min(4000, $TimeoutMs)))
    do {
        # A transport action belongs to the session it was sent to. A different
        # player becoming current cannot verify that action's result.
        $observed = if ($null -ne $Session) { $Session } else { Get-MediaSession $SpotifyOnly }
        $state = Get-MediaState $observed
        if ($Expected -eq 'TrackChanged') {
            if ($state.title -and $state.status -in @('Playing', 'Paused') -and ($state.title -ne $PreviousTitle -or $state.artist -ne $PreviousArtist)) { return $state }
        } elseif ($state.status -eq $Expected -and (-not $PreviousTitle -or $state.title -ne $PreviousTitle) -and
            (-not $SpotifyOnly -or $Expected -ne 'Playing' -or -not [string]::IsNullOrWhiteSpace($state.title)) -and
            (-not $Song -or (Test-SpotifySong $state $Song))) { return $state }
        Start-Sleep -Milliseconds 120
    } while ([DateTime]::UtcNow -lt $deadline)
    return $null
}

function Play-SpotifyCollection($Request) {
    $target = [string]$Request.term
    $song = $Request.action -eq 'SONG'
    if ($song) {
        # A matching paused session can resume without opening a search page.
        # Once dispatched, only that same session can confirm playback.
        $session = Get-MediaSession $true
        if ($session) {
            $current = Get-MediaState $session
            if (Test-SpotifySong $current $target) {
                if ($current.status -eq 'Playing') { return New-SongReceipt $current $target }
                if ($current.status -eq 'Paused') {
                    $script:mediaDispatched = $true
                    $accepted = Await-Media ($session.TryPlayAsync()) ([bool])
                    if (-not $accepted) {
                        return @{ ok = $false; verified = $false; source = 'spotify'; message = 'Spotify declined playback. Check your account or playback restrictions.' }
                    }
                    $confirmed = Wait-Playback $true 'Playing' -Session $session -Song $target
                    return New-SongReceipt $confirmed $target $true
                }
            }
        }
    }
    $uri = 'spotify:search:' + [Uri]::EscapeDataString($target)
    if ($Request.action -eq 'LIKED') { $target = 'Liked Songs'; $uri = 'spotify:collection:tracks' }
    if ($Request.action -eq 'LIBRARY') { $uri = 'spotify:collection:playlists' }
    $script:mediaDispatched = $true
    Start-Process -FilePath $uri | Out-Null
    $deadline = [DateTime]::UtcNow.AddSeconds(9)
    $selected = $Request.action -ne 'LIBRARY'
    $invoked = $false
    $playingLabel = '^Pause\s+' + [regex]::Escape($target) + '(?:\s+by\s+.+)?$'
    $playLabel = '^Play\s+' + [regex]::Escape($target) + '(?:\s+by\s+.+)?$'
    do {
        $root = Get-SpotifyRoot
        if ($root) {
            if (-not $selected) {
                $condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Hyperlink)
                $libraryLabel = '^' + [regex]::Escape($target) + '\s+(?:Pinned\s+)?Playlist\s+'
                $matches = @($root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition) | Where-Object { -not $_.Current.IsOffscreen -and $_.Current.Name -match $libraryLabel })
                if ($matches.Count -eq 1) { Invoke-SpotifyControl $matches[0]; $selected = $true }
                elseif ($matches.Count -gt 1) { return @{ ok = $false; message = "There is more than one library item named $target. Open the one you want, then ask me to resume playback." } }
            } else {
                $buttons = @(Get-SpotifyButtons $root)
                $playing = @($buttons | Where-Object { $_.Current.Name -match $playingLabel })
                if ($playing.Count -gt 0) {
                    if ($song) { return New-SongReceipt (Wait-Playback $true 'Playing' -Song $target) $target $invoked }
                    $state = Wait-Playback $true 'Playing'
                    if ($state) {
                        $message = "$target is playing now."
                        if ($Request.action -eq 'LIKED') { $message = 'Your liked songs are playing now.' }
                        return @{ ok = $true; verified = $true; message = $message; title = $state.title; artist = $state.artist; source = 'spotify' }
                    }
                    break
                }
                if (-not $invoked) {
                    $play = @($buttons | Where-Object { $_.Current.Name -match $playLabel })
                    if ($play.Count -eq 1 -or ($play.Count -gt 1 -and $Request.action -in @('LIKED', 'LIBRARY'))) {
                        Invoke-SpotifyControl $play[0]
                        $invoked = $true
                        # Read the session immediately. No need to rescan the entire window for a Pause button.
                        if ($song) { return New-SongReceipt (Wait-Playback $true 'Playing' -Song $target) $target $true }
                    }
                    elseif ($play.Count -gt 1) { return @{ ok = $false; message = "Spotify shows multiple matches for $target. Tell me the artist or exact playlist name." } }
                }
            }
        }
        Start-Sleep -Milliseconds 160
    } while ([DateTime]::UtcNow -lt $deadline)
    return @{ ok = $false; verified = $false; dispatched = $invoked; message = "I opened Spotify, but couldn't verify playback of $target. Check that you're signed in and that its Play button is available." }
}

function Invoke-MediaRequest($Request) {
    $nativePlayInvoked = $false
    if ($Request.action -eq 'OPEN') { return Open-Spotify }
    if ($Request.action -in @('LIKED', 'SONG', 'ALBUM', 'PLAYLIST', 'ARTIST', 'LIBRARY')) { return Play-SpotifyCollection $Request }
    if ($Request.action -in @('VOLUME_SET', 'VOLUME_STATUS', 'VOLUME_RAISE_BY', 'VOLUME_LOWER_BY', 'VOLUME_UP', 'VOLUME_DOWN', 'VOLUME_MUTE', 'VOLUME_MUTE_ON', 'VOLUME_MUTE_OFF')) { return Invoke-VolumeRequest $Request }
    if ($Request.action -eq 'RELOAD') {
        $oldProcesses = @(Get-Process -Name Spotify -ErrorAction SilentlyContinue)
        $script:mediaDispatched = $true
        $oldProcesses | Stop-Process -Force
        foreach ($oldProcess in $oldProcesses) { $null = $oldProcess.WaitForExit(1500) }
        Start-Process -FilePath 'spotify:' | Out-Null
        $deadline = [DateTime]::UtcNow.AddSeconds(8)
        do {
            $session = Get-MediaSession $true
            if ($session -and (Get-SpotifyRoot)) { break }
            Start-Sleep -Milliseconds 150
        } while ([DateTime]::UtcNow -lt $deadline)
    } else { $session = Get-MediaSession ([bool]$Request.spotifyOnly) }
    if (-not $session -and $Request.action -eq 'PLAY' -and $Request.spotifyOnly -eq $true) {
        # "Play Spotify" also works when the app is closed or has not yet
        # published its media session. Opening a window is not playback proof.
        # When the catalog worker already verified the window, proceed to
        # session discovery without sending a second launch URI.
        if ($Request.spotifyWindowVerified -ne $true) {
            $opened = Open-Spotify
            if (-not $opened.ok) { return $opened }
        }
        $prepared = Wait-SpotifySession
        $session = $prepared.session
        $nativePlayInvoked = $prepared.playInvoked
        if (-not $session) {
            return @{ ok = $false; verified = $false; dispatched = [bool]$nativePlayInvoked; source = 'spotify'; message = 'Spotify is open, but it has no playable session yet. Sign in or choose a song in Spotify, then ask me to play it.' }
        }
    }
    if (-not $session) {
        $message = 'No active music player is available. Open Spotify, sign in, and choose a song first.'
        if ($Request.action -eq 'STATUS') {
            $source = if ($Request.spotifyOnly) { 'spotify' } else { 'media' }
            return @{ ok = $false; verified = $true; status = 'Closed'; source = $source; reason = 'no-session'; message = $message }
        }
        return @{ ok = $false; dispatched = ($Request.action -eq 'RELOAD'); message = $message }
    }
    if ($nativePlayInvoked) {
        $confirmed = Wait-Playback $true 'Playing' '' $session
        if (-not $confirmed) { return @{ ok = $false; verified = $false; dispatched = $true; source = 'spotify'; message = 'Spotify did not confirm playback after Play. Choose a song or check for a sign-in prompt in Spotify.' } }
        return @{ ok = $true; verified = $true; message = 'Playing ' + $confirmed.title + '.'; title = $confirmed.title; artist = $confirmed.artist; status = $confirmed.status; source = 'spotify' }
    }
    $state = Get-MediaState $session
    if ($Request.action -eq 'STATUS') {
        if (-not $state.title) { return @{ ok = $false; message = 'The player is not reporting a song right now.' } }
        $message = $state.title
        if ($state.artist) { $message += ' by ' + $state.artist }
        switch ($state.status) {
            'Playing' { $message = 'Playing ' + $message + '.' }
            'Paused' { $message += ' is paused.' }
            'Stopped' { $message += ' has stopped.' }
            default { $message += '. The player has not confirmed playback.' }
        }
        $source = if ($Request.spotifyOnly) { 'spotify' } else { 'media' }
        return @{ ok = $true; verified = $true; message = $message; title = $state.title; artist = $state.artist; status = $state.status; source = $source }
    }
    $expected = 'Playing'
    $previousTitle = ''
    $previousArtist = ''
    if (($Request.action -eq 'PAUSE' -and $state.status -eq 'Paused') -or ($Request.action -eq 'PLAY' -and $state.status -eq 'Playing')) {
        if ($Request.action -eq 'PLAY' -and $Request.spotifyOnly -eq $true -and [string]::IsNullOrWhiteSpace($state.title)) {
            # A late title is a readback problem. Never send another Play or
            # override a user pause while waiting for it.
            $metadata = [Diagnostics.Stopwatch]::StartNew()
            for ($read = 0; $read -lt 2 -and [string]::IsNullOrWhiteSpace($state.title); $read++) {
                if ($metadata.ElapsedMilliseconds -ge 240) { break }
                Start-Sleep -Milliseconds 80
                $remaining = 320 - [int]$metadata.ElapsedMilliseconds
                if ($remaining -le 0) { break }
                $state = Get-MediaState $session $remaining
                if ($state.status -ne 'Playing') {
                    return @{ ok = $false; verified = $false; source = 'spotify'; message = 'Spotify playback changed while I was checking. I left it alone.' }
                }
            }
            if ([string]::IsNullOrWhiteSpace($state.title)) {
                return @{ ok = $false; verified = $false; source = 'spotify'; message = 'Spotify is not reporting a playable song yet. Choose a song in Spotify, then ask me to play it.' }
            }
        }
        $message = 'Playback is already paused.'
        if ($state.status -eq 'Playing') { $message = 'Music is already playing.' }
        $source = if ($Request.spotifyOnly) { 'spotify' } else { 'media' }
        return @{ ok = $true; verified = $true; message = $message; title = $state.title; artist = $state.artist; status = $state.status; source = $source }
    }
    $script:mediaDispatched = $true
    switch ($Request.action) {
        'PAUSE' { $operation = $session.TryPauseAsync(); $expected = 'Paused' }
        'PLAY' { $operation = $session.TryPlayAsync() }
        'RELOAD' { $operation = $session.TryPlayAsync() }
        'PLAY_PAUSE' { if ($state.status -eq 'Playing') { $operation = $session.TryPauseAsync(); $expected = 'Paused' } else { $operation = $session.TryPlayAsync() } }
        'NEXT' { $operation = $session.TrySkipNextAsync(); $previousTitle = $state.title; $previousArtist = $state.artist; $expected = 'TrackChanged' }
        'PREV' { $operation = $session.TrySkipPreviousAsync(); $previousTitle = $state.title; $previousArtist = $state.artist; $expected = 'TrackChanged' }
        default { throw 'Unsupported media command.' }
    }
    $accepted = Await-Media $operation ([bool])
    # Windows returned a definitive rejection. Polling a different state
    # for four seconds cannot turn it into a successful request.
    if (-not $accepted) {
        return @{ ok = $false; verified = $false; dispatched = ($Request.action -eq 'RELOAD'); message = 'The player declined that change. Check for a sign-in prompt or playback restriction.' }
    }
    $confirmed = Wait-Playback ([bool]$Request.spotifyOnly) $expected $previousTitle $session $previousArtist
    if (-not $confirmed) { return @{ ok = $false; verified = $false; dispatched = $true; message = 'The player did not confirm that change. Check Spotify for a sign-in prompt or playback restriction.' } }
    $message = 'Playback resumed.'
    if ($expected -eq 'Paused') { $message = 'Playback paused.' }
    elseif ($confirmed.status -eq 'Paused') { $message = 'Selected ' + $confirmed.title + '. Playback is paused.' }
    elseif ($confirmed.title) { $message = 'Playing ' + $confirmed.title + '.' }
    $source = if ($Request.spotifyOnly) { 'spotify' } else { 'media' }
    return @{ ok = $true; verified = $true; message = $message; title = $confirmed.title; artist = $confirmed.artist; status = $confirmed.status; source = $source }
}

while ($null -ne ($line = [Console]::ReadLine())) {
    $request = $null
    # Exceptions after dispatch cannot prove that the action failed.
    $script:mediaDispatched = $false
    try {
        $request = $line | ConvertFrom-Json
        $result = Invoke-MediaRequest $request
    } catch {
        $result = @{ ok = $false; verified = $false; dispatched = $script:mediaDispatched; message = 'Media control failed: ' + $_.Exception.GetBaseException().Message }
    }
    @{ id = $request.id; result = $result } | ConvertTo-Json -Compress -Depth 6 | ForEach-Object { [Console]::WriteLine($_) }
}
