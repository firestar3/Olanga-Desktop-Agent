// Compiled in place of Windows.Media and Windows.Foundation. No Windows
// session can be queried by this executable, even on a developer's PC.
using System;

namespace Windows.Foundation
{
    internal enum AsyncStatus { Completed }
    internal interface IAsyncOperation<T>
    {
        Action<IAsyncOperation<T>, AsyncStatus> Completed { set; }
        void Cancel();
        T GetResults();
    }
    internal sealed class FakeOperation<T> : IAsyncOperation<T>
    {
        private readonly T value;
        internal FakeOperation(T result) { value = result; }
        public Action<IAsyncOperation<T>, AsyncStatus> Completed
        {
            set { value(this, AsyncStatus.Completed); }
        }
        public void Cancel() { }
        public T GetResults() { return value; }
    }
}

namespace Windows.Media.Control
{
    using Windows.Foundation;
    using Player = Windows.Media.Control.GlobalSystemMediaTransportControlsSession;

    internal sealed class GlobalSystemMediaTransportControlsSessionManager
    {
        internal static readonly string Mode = Environment.GetEnvironmentVariable("OLANGA_FAKE_PLAYER") ?? "";
        private int reads;
        private readonly Player browser = new Player("browser");
        private readonly Player spotify = new Player(Mode == "store" ? "SpotifyAB.SpotifyMusic_test!Spotify" : "Spotify.exe");

        internal static IAsyncOperation<GlobalSystemMediaTransportControlsSessionManager> RequestAsync()
        {
            return new FakeOperation<GlobalSystemMediaTransportControlsSessionManager>(new GlobalSystemMediaTransportControlsSessionManager());
        }

        internal Player[] GetSessions()
        {
            reads++;
            if (Mode.StartsWith("ui-", StringComparison.Ordinal))
            {
                if (SpotifyWindow.Invoked && Mode == "ui-read-error") throw new InvalidOperationException();
                if (SpotifyWindow.Invoked || (Mode == "ui-race" && SpotifyWindow.Scans >= 2))
                {
                    spotify.PlaybackStatus = "Playing";
                    return new [] { spotify };
                }
                if (Mode == "ui-late" && SpotifyWindow.Scans > 0 && reads >= 7) return new [] { spotify };
                return new [] { browser };
            }
            if (Mode == "missing" || (Mode == "cold" && reads == 1) ||
                ((Mode == "delayed" || Mode == "autoplay") && reads <= 3))
                return new [] { browser, new Player("Spotify.exe.fake") };
            return new [] { browser, new Player("NotSpotify.exe"), spotify };
        }

        internal Player GetCurrentSession()
        {
            if (Mode == "missing") return null;
            return Mode == "switch" && browser.Writes > 0 ? spotify : browser;
        }
    }

    internal sealed class GlobalSystemMediaTransportControlsSession
    {
        private static string Mode { get { return GlobalSystemMediaTransportControlsSessionManager.Mode; } }
        internal readonly string SourceAppUserModelId;
        internal int Writes;
        private int reads;
        internal string Title, Artist = "Nia";
        internal string PlaybackStatus;

        internal GlobalSystemMediaTransportControlsSession(string source)
        {
            SourceAppUserModelId = source;
            Title = Mode == "empty" ? "" : source == "browser" ? "Web" : "Sun\t\u2600\nDay";
            PlaybackStatus = Mode == "stopped" ? "Stopped" :
                Mode == "playing" || Mode == "autoplay" || (Mode == "switch" && source == "browser") ? "Playing" : "Paused";
            if (Mode == "late-title" || Mode == "user-paused" || Mode == "no-title")
            {
                Title = "";
                PlaybackStatus = "Playing";
            }
        }
        internal IAsyncOperation<Player> TryGetMediaPropertiesAsync()
        {
            reads++;
            if (Mode == "late-title" && reads == 3) Title = "Now playing";
            if (Mode == "user-paused" && reads >= 2) { Title = "Do not resume"; PlaybackStatus = "Paused"; }
            if (Mode == "unavailable" || (Writes > 0 && Mode == "read-error"))
                throw new InvalidOperationException("Private player detail");
            return new FakeOperation<Player>(this);
        }
        internal Player GetPlaybackInfo() { return this; }
        private IAsyncOperation<bool> Apply(string op)
        {
            Console.Error.WriteLine(SourceAppUserModelId + ":" + op);
            Writes++;
            if (Mode == "error") throw new InvalidOperationException("Private playback detail");
            if (Mode == "rejected") return new FakeOperation<bool>(false);
            if (Mode != "switch" && Mode != "unchanged")
            {
                if (op == "PLAY") PlaybackStatus = "Playing";
                else if (op == "PAUSE") PlaybackStatus = "Paused";
                else if (Mode == "same-title") Artist = "Other";
                else Title = op == "NEXT" ? "Second" : "First";
            }
            return new FakeOperation<bool>(true);
        }
        internal IAsyncOperation<bool> TryPlayAsync() { return Apply("PLAY"); }
        internal IAsyncOperation<bool> TryPauseAsync() { return Apply("PAUSE"); }
        internal IAsyncOperation<bool> TrySkipNextAsync() { return Apply("NEXT"); }
        internal IAsyncOperation<bool> TrySkipPreviousAsync() { return Apply("PREV"); }
    }
}

// Replaces the entire accessibility adapter as well as the session API.
internal static class SpotifyWindow
{
    internal static int Scans;
    internal static bool Invoked;

    internal static Action FindPlay(int processId, long handle, out string identity, out bool ambiguous)
    {
        var mode = Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager.Mode;
        Scans++;
        identity = mode == "ui-changing" ? Scans.ToString() : "77";
        ambiguous = mode == "ui-multiple";
        if (processId != 23 || handle != 4294967298L || ambiguous || mode == "ui-late") return null;
        if (mode == "ui-busy" && Scans == 1) throw new InvalidOperationException();
        return delegate
        {
            Console.Error.WriteLine("Spotify button:PLAY");
            Invoked = true;
            if (mode == "ui-throw") throw new InvalidOperationException("Private playback detail");
        };
    }
}
