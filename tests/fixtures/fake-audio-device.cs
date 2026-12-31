using System;

// Test-only replacement. This source has no COM, Windows or audio APIs.
public sealed class OlangaVolumeState {
  public double Level { get; set; }
  public bool Muted { get; set; }
}
public sealed class OlangaSystemAudio : IDisposable {
  static double level = 20;
  static bool muted = true;
  public OlangaVolumeState Read() {
    if (Environment.GetEnvironmentVariable("TEST_AUDIO") == "offline") throw new InvalidOperationException();
    return new OlangaVolumeState { Level = level, Muted = muted };
  }
  public void SetLevel(double value) { SetLevel(value, true); }
  public void SetLevel(double value, bool unmute) {
    if (Environment.GetEnvironmentVariable("TEST_AUDIO") == "stuck") return;
    level = value;
    if (Environment.GetEnvironmentVariable("TEST_AUDIO") == "read-error") throw new InvalidOperationException();
    if (unmute && value > 0) muted = false;
  }
  public void SetMuted(bool value) {
    if (Environment.GetEnvironmentVariable("TEST_AUDIO") != "stuck") muted = value;
  }
  public void Dispose() {}
}
