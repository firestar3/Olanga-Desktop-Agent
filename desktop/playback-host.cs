using System;
using System.Diagnostics;
using System.Globalization;
using System.Threading;
using Windows.Media.Control;

// Transport for one selected player. Only a verified Spotify startup can
// use the single Play control. This process never launches applications.
internal static class PlaybackHost
{
    private static GlobalSystemMediaTransportControlsSessionManager manager;

    private static GlobalSystemMediaTransportControlsSession Select(bool spotify)
    {
        if (manager == null)
            manager = MediaRuntime.Read(GlobalSystemMediaTransportControlsSessionManager.RequestAsync(), 3500);
        if (!spotify) return manager.GetCurrentSession();
        foreach (var session in manager.GetSessions())
            if (MediaRuntime.IsSpotify(session.SourceAppUserModelId)) return session;
        return null;
    }

    private sealed class Snapshot
    {
        internal readonly string Title, Artist, Status;

        internal Snapshot(GlobalSystemMediaTransportControlsSession session, int timeout)
        {
            var track = MediaRuntime.Read(session.TryGetMediaPropertiesAsync(), timeout);
            Title = track.Title ?? "";
            Artist = track.Artist ?? "";
            Status = session.GetPlaybackInfo().PlaybackStatus.ToString();
        }

        internal string Receipt(string kind)
        {
            return kind + "\t" + Status + "\t" + MediaRuntime.Encode(Title) + "\t" + MediaRuntime.Encode(Artist);
        }

        internal bool ChangedFrom(Snapshot start)
        {
            return (Status == "Playing" || Status == "Paused") && !string.IsNullOrWhiteSpace(Title) &&
                (!string.Equals(Title, start.Title, StringComparison.OrdinalIgnoreCase) ||
                 !string.Equals(Artist, start.Artist, StringComparison.OrdinalIgnoreCase));
        }
    }

    private static string Execute(string action, bool spotify)
    {
        GlobalSystemMediaTransportControlsSession session;
        // The sole safe hand-off is before any write. A missing Spotify
        // session for Play needs the existing launch and sign-in flow.
        try
        {
            session = Select(spotify);
            if (session == null) return spotify && action == "PLAY" ? "COLD" : "NONE";
        }
        catch
        {
            manager = null;
            return "DEFER";
        }

        return Transport(action, spotify, session);
    }

    // Some Spotify builds publish a session late, or only after their first
    // Play. The catalog just verified this one window after a COLD reply.
    private static string WaitForSpotify(int processId, long handle)
    {
        var clock = Stopwatch.StartNew();
        bool invoked = false, ambiguous = false;
        long nextScan = 0;
        while (clock.ElapsedMilliseconds < 5000)
        {
            GlobalSystemMediaTransportControlsSession session;
            Action play = null;
            try
            {
                session = Select(true);
                if (session == null && !invoked && !ambiguous && clock.ElapsedMilliseconds >= nextScan)
                {
                    // An accessibility scan can be much slower than reading
                    // the session list. Bound its frequency during startup.
                    try
                    {
                        string first, second;
                        var found = SpotifyWindow.FindPlay(processId, handle, out first, out ambiguous);
                        if (found != null && !ambiguous && !string.IsNullOrEmpty(first))
                        {
                            var fresh = SpotifyWindow.FindPlay(processId, handle, out second, out ambiguous);
                            if (fresh != null && !ambiguous && first == second) play = fresh;
                            else ambiguous = true;
                        }
                    }
                    catch (System.IO.FileNotFoundException) { return "DEFER"; }
                    catch (TypeLoadException) { return "DEFER"; }
                    catch { /* Spotify may be replacing its startup window. */ }
                    nextScan = clock.ElapsedMilliseconds + 400;
                    // The player may have appeared while we inspected the UI.
                    // Always prefer that session to a button.
                    session = Select(true);
                }
            }
            catch
            {
                manager = null;
                return invoked ? "UNCONFIRMED" : "DEFER";
            }
            if (session != null)
            {
                if (invoked) return Verify(session, true, false, null);
                if (clock.ElapsedMilliseconds >= 5000) break;
                return Transport("PLAY", true, session);
            }
            if (play != null && clock.ElapsedMilliseconds < 5000)
            {
                // Treat an exception during invocation as an uncertain write.
                // Every remaining step in this job is read-only.
                invoked = true;
                play();
            }
            Thread.Sleep(Math.Max(0, Math.Min(120, 5000 - (int)clock.ElapsedMilliseconds)));
        }
        return invoked ? "UNCONFIRMED" : "NOTREADY";
    }

    private static string Transport(string action, bool spotify, GlobalSystemMediaTransportControlsSession session)
    {
        Snapshot before;
        try
        {
            before = new Snapshot(session, 3500);
            // On startup, Windows may publish Playing before the track title.
            // Read only this session. A user pause during the wait must never
            // turn an already-playing request into a second Play command.
            if (spotify && action == "PLAY" && before.Status == "Playing" && string.IsNullOrWhiteSpace(before.Title))
            {
                var metadata = Stopwatch.StartNew();
                for (int read = 0; read < 2 && string.IsNullOrWhiteSpace(before.Title); read++)
                {
                    if (metadata.ElapsedMilliseconds >= 240) break;
                    Thread.Sleep(80);
                    int remaining = 320 - (int)metadata.ElapsedMilliseconds;
                    if (remaining <= 0) break;
                    before = new Snapshot(session, remaining);
                    if (before.Status != "Playing") return "CHANGED";
                }
            }
        }
        catch
        {
            // No transport write was attempted. The user can try again.
            manager = null;
            return "UNAVAILABLE";
        }
        if (action == "STATUS") return before.Receipt("STATUS");
        if ((action == "PLAY" && before.Status == "Playing") ||
            (action == "PAUSE" && before.Status == "Paused"))
            return before.Receipt("ALREADY");

        bool skip = action == "NEXT" || action == "PREV";
        bool pause = action == "PAUSE" || (action == "PLAY_PAUSE" && before.Status == "Playing");
        bool accepted;
        if (action == "NEXT") accepted = MediaRuntime.Read(session.TrySkipNextAsync(), 3500);
        else if (action == "PREV") accepted = MediaRuntime.Read(session.TrySkipPreviousAsync(), 3500);
        else if (pause) accepted = MediaRuntime.Read(session.TryPauseAsync(), 3500);
        else accepted = MediaRuntime.Read(session.TryPlayAsync(), 3500);
        if (!accepted) return "REJECTED";
        return Verify(session, spotify, pause, skip ? before : null);
    }

    private static string Verify(GlobalSystemMediaTransportControlsSession session, bool spotify, bool pause, Snapshot previousTrack)
    {

        // Verify only the exact object selected before dispatch. Reacquiring
        // the current player could confirm the wrong application.
        var clock = Stopwatch.StartNew();
        while (clock.ElapsedMilliseconds < 4000)
        {
            var remaining = Math.Max(1, 4000 - (int)clock.ElapsedMilliseconds);
            var current = new Snapshot(session, Math.Min(3500, remaining));
            if (previousTrack != null ? current.ChangedFrom(previousTrack) : current.Status == (pause ? "Paused" : "Playing") &&
                (pause || !spotify || !string.IsNullOrWhiteSpace(current.Title)))
                return current.Receipt("OK");
            Thread.Sleep(Math.Max(0, Math.Min(120, 4000 - (int)clock.ElapsedMilliseconds)));
        }
        return "UNCONFIRMED";
    }

    private static bool Supported(string name)
    {
        return name == "PLAY" || name == "PAUSE" || name == "PLAY_PAUSE" ||
            name == "NEXT" || name == "PREV" || name == "STATUS";
    }

    [MTAThread]
    private static int Main()
    {
        Console.WriteLine("OLANGA_PLAYBACK_V2");
        long coldId = 0;
        string line;
        while ((line = Console.ReadLine()) != null)
        {
            if (line.Length > 64) return 1;
            var fields = line.Split('\t');
            long id, handle = 0;
            int processId = 0;
            bool window = fields.Length == 5;
            if ((!window && fields.Length != 3) || !Supported(fields[1]) || (fields[2] != "spotify" && fields[2] != "media") ||
                !long.TryParse(fields[0], NumberStyles.None, CultureInfo.InvariantCulture, out id) || id < 1)
                return 1;
            if (window && (coldId == 0 || id <= coldId || fields[1] != "PLAY" || fields[2] != "spotify" ||
                !int.TryParse(fields[3], NumberStyles.None, CultureInfo.InvariantCulture, out processId) || processId < 1 ||
                !long.TryParse(fields[4], NumberStyles.None, CultureInfo.InvariantCulture, out handle) || handle < 1))
                return 1;
            string result;
            try { result = window ? WaitForSpotify(processId, handle) : Execute(fields[1], fields[2] == "spotify"); }
            catch
            {
                // A failed operation or readback may have already changed the
                // player. Never request a retry across this boundary.
                manager = null;
                result = "UNCONFIRMED";
            }
            coldId = result == "COLD" ? id : 0;
            Console.WriteLine(line + "\t" + result);
        }
        return 0;
    }
}
