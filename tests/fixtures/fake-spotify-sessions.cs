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
            set { if (Environment.GetEnvironmentVariable("OLANGA_FAKE_STATUS") != "timeout") value(this, AsyncStatus.Completed); }
        }
        public void Cancel() { }
        public T GetResults() { return value; }
    }
}

namespace Windows.Media.Control
{
    using Windows.Foundation;
    internal sealed class GlobalSystemMediaTransportControlsSessionManager
    {
        internal static IAsyncOperation<GlobalSystemMediaTransportControlsSessionManager> RequestAsync()
        {
            return new FakeOperation<GlobalSystemMediaTransportControlsSessionManager>(new GlobalSystemMediaTransportControlsSessionManager());
        }

        internal Player[] GetSessions()
        {
            var mode = Environment.GetEnvironmentVariable("OLANGA_FAKE_STATUS");
            if (mode == "error") throw new InvalidOperationException("Do not leak session details");
            return new Player[] {
                new Player("msedge.exe"), new Player("NotSpotify.exe"), new Player("Spotify.exe.fake"),
                new Player(mode == "closed" ? "Chrome.exe" : mode == "store" ?
                    "SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify" : "sPoTiFy.ExE")
            };
        }
    }

    internal sealed class Player
    {
        internal readonly string SourceAppUserModelId;
        internal Player(string source) { SourceAppUserModelId = source; }
        internal IAsyncOperation<Player> TryGetMediaPropertiesAsync()
        {
            if (!SourceAppUserModelId.Equals("Spotify.exe", StringComparison.OrdinalIgnoreCase) &&
                !SourceAppUserModelId.StartsWith("SpotifyAB.")) throw new InvalidOperationException("Other session accessed");
            return new FakeOperation<Player>(this);
        }
        internal string Title
        {
            get {
                var mode = Environment.GetEnvironmentVariable("OLANGA_FAKE_STATUS");
                if (mode == "empty") return "";
                if (mode == "long") return new string('a', 50000);
                return "S\u00f3l\t\"\u661f\u7a7a\"\n\ud83c\udfb5";
            }
        }
        internal string Artist { get { return "Florence + The Machine"; } }
        internal Player GetPlaybackInfo() { return this; }
        internal string PlaybackStatus { get { return Environment.GetEnvironmentVariable("OLANGA_FAKE_STATUS") == "store" ? "Paused" : "Playing"; } }
    }
}
