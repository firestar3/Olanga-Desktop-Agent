// A private, volume-only worker. No audio device is opened until a validated
// request arrives on stdin. Each request binds to the current output device.
using System;
using System.Globalization;
using System.IO;
using System.Text;
using System.Threading;

internal static class VolumeHost {
  private sealed class Request {
    public int id;
    public string action;
    public double? level;
    public bool dispatched;
  }
  private sealed class Receipt {
    public bool ok;
    public string message;
    public double? volume;
    public bool? muted;
  }

  private static bool Valid(Request request) {
    if (request == null || request.id < 1) return false;
    if (request.action == "VOLUME_SET") return request.level >= 0 && request.level <= 100;
    if (request.action == "VOLUME_RAISE_BY" || request.action == "VOLUME_LOWER_BY") {
      return request.level >= 1 && request.level <= 100 && request.level == Math.Truncate(request.level.Value);
    }
    if (request.level != null) return false;
    switch (request.action) {
      case "VOLUME_STATUS": case "VOLUME_UP": case "VOLUME_DOWN":
      case "VOLUME_MUTE": case "VOLUME_MUTE_ON": case "VOLUME_MUTE_OFF": return true;
      default: return false;
    }
  }
  private static Receipt Report(OlangaVolumeState state, bool verified, bool muteChange) {
    string level = state.Level.ToString("0.##", CultureInfo.InvariantCulture) + "%.";
    string message = verified
      ? "System volume is " + level + (state.Muted ? " Muted." : "")
      : "Windows did not confirm the requested volume. It reports " + level;
    if (muteChange) message = verified
      ? (state.Muted ? "System audio is muted." : "System audio is unmuted.")
      : "Windows did not confirm the requested mute state.";
    return new Receipt { ok = verified, message = message, volume = state.Level, muted = state.Muted };
  }
  private static Receipt Execute(Request request) {
    if (!Valid(request)) return new Receipt { message = "Invalid volume request." };
    using (var audio = new OlangaSystemAudio()) {
      var before = audio.Read();
      double target = before.Level;
      bool muted = before.Muted;
      bool muteChange = false;
      // Read, adjust and verify against this same output. A relative
      // adjustment must never implicitly switch on a muted speaker.
      bool relative = request.action == "VOLUME_RAISE_BY" || request.action == "VOLUME_LOWER_BY";
      switch (request.action) {
        case "VOLUME_STATUS": return Report(before, true, false);
        case "VOLUME_UP": target = Math.Min(100, target + 10); break;
        case "VOLUME_DOWN": target = Math.Max(0, target - 10); break;
        case "VOLUME_RAISE_BY": target = Math.Min(100, target + request.level.Value); break;
        case "VOLUME_LOWER_BY": target = Math.Max(0, target - request.level.Value); break;
        case "VOLUME_SET": target = request.level.Value; break;
        case "VOLUME_MUTE": case "VOLUME_MUTE_ON": case "VOLUME_MUTE_OFF":
          muteChange = true;
          muted = request.action == "VOLUME_MUTE" ? !before.Muted : request.action == "VOLUME_MUTE_ON";
          break;
      }
      request.dispatched = true;
      if (muteChange) audio.SetMuted(muted);
      else if (relative) audio.SetLevel(target, false);
      else {
        audio.SetLevel(target);
        if (target > 0) muted = false;
      }
      var elapsed = System.Diagnostics.Stopwatch.StartNew();
      while (true) {
        var actual = audio.Read();
        if (Math.Abs(actual.Level - target) <= 0.5 && actual.Muted == muted) return Report(actual, true, muteChange);
        if (elapsed.ElapsedMilliseconds >= 2000) return Report(actual, false, muteChange);
        Thread.Sleep(80);
      }
    }
  }

  private static int Main(string[] args) {
    if (args.Length != 0) return 1;
    try {
      using (var input = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8))
      using (var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false))) {
        output.AutoFlush = true;
        // The parent may select the PowerShell fallback until this handshake.
        // After dispatch it must never retry a request with an unknown result.
        output.WriteLine("OLANGA_VOLUME_V1");
        string line;
        while ((line = input.ReadLine()) != null) {
          if (line.Length > 80) return 1;
          string[] parts = line.Split('\t');
          if (parts.Length != 3) return 1;
          int id; double level;
          if (!Int32.TryParse(parts[0], NumberStyles.None, CultureInfo.InvariantCulture, out id)) return 1;
          var request = new Request { id = id, action = parts[1] };
          if (parts[2].Length > 0) {
            if (!Double.TryParse(parts[2], NumberStyles.Float, CultureInfo.InvariantCulture, out level)) return 1;
            request.level = level;
          }
          Receipt result;
          try { result = Execute(request); }
          catch (Exception) {
            result = new Receipt { message = "Windows couldn't confirm the volume. Check the active output device." };
          }
          output.WriteLine(String.Join("\t", new string[] {
            id.ToString(CultureInfo.InvariantCulture), result.ok ? "ok" : request.dispatched ? "error" : "unavailable",
            result.volume.HasValue ? result.volume.Value.ToString(CultureInfo.InvariantCulture) : "",
            result.muted.HasValue ? (result.muted.Value ? "1" : "0") : "", result.message
          }));
        }
      }
      return 0;
    } catch (Exception) {
      return 1;
    }
  }
}
