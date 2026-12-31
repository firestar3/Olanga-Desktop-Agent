using System;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using Windows.Foundation;

internal static class MediaRuntime
{
    private static readonly Regex SpotifyId = new Regex(
        @"\A(?:Spotify\.exe|Spotify(?:AB)?\.SpotifyMusic_[^!]+!Spotify)\z",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    internal static bool IsSpotify(string id) { return SpotifyId.IsMatch(id ?? ""); }

    internal static T Read<T>(IAsyncOperation<T> operation, int timeout = 1750)
    {
        var completion = new TaskCompletionSource<AsyncStatus>();
        operation.Completed = (sender, status) => completion.TrySetResult(status);
        if (!completion.Task.Wait(timeout))
        {
            operation.Cancel();
            throw new TimeoutException();
        }
        return operation.GetResults();
    }

    // Preserve tabs, line breaks and international titles without a JSON
    // serializer or dependence on the current Windows console code page.
    internal static string Encode(string value)
    {
        value = value ?? "";
        if (value.Length > 512) value = value.Substring(0, 512);
        return ":" + Convert.ToBase64String(Encoding.UTF8.GetBytes(value));
    }
}
