using System;
using System.Globalization;
using Windows.Media.Control;

// Read-only observer for the Home card. This process has no playback,
// volume, user-interface or launch commands. Metadata stays on its pipe.
internal static class SpotifyStatus
{
    private static GlobalSystemMediaTransportControlsSessionManager manager;

    private static string Snapshot()
    {
        if (manager == null)
            manager = MediaRuntime.Read(GlobalSystemMediaTransportControlsSessionManager.RequestAsync());
        foreach (var session in manager.GetSessions())
        {
            if (!MediaRuntime.IsSpotify(session.SourceAppUserModelId)) continue;
            var track = MediaRuntime.Read(session.TryGetMediaPropertiesAsync());
            var status = session.GetPlaybackInfo().PlaybackStatus;
            return status.ToString() + "\t" + MediaRuntime.Encode(track.Title) + "\t" + MediaRuntime.Encode(track.Artist);
        }
        return "Closed\t:\t:";
    }

    [MTAThread]
    private static int Main()
    {
        Console.WriteLine("OLANGA_SPOTIFY_V1");
        string line;
        while ((line = Console.ReadLine()) != null)
        {
            if (line.Length > 32) return 1;
            var fields = line.Split('\t');
            long id;
            if (fields.Length != 2 || fields[1] != "STATUS" ||
                !long.TryParse(fields[0], NumberStyles.None, CultureInfo.InvariantCulture, out id) || id < 1)
                return 1;
            try { Console.WriteLine(fields[0] + "\t" + Snapshot()); }
            catch
            {
                // Keep provider failures and expired sessions distinct from
                // a verified absence of Spotify. The caller can read again.
                Console.WriteLine(fields[0] + "\tUnavailable\t:\t:");
                return 2;
            }
        }
        return 0;
    }
}
