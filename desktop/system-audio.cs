using System;
using System.Runtime.InteropServices;
// Core Audio's endpoint volume controls the Windows output volume. A successful
// setter is followed by a separate read before either worker reports success.
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
internal class OlangaDeviceEnumerator {}
[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IOlangaDeviceEnumerator {
  [PreserveSig] int EnumAudioEndpoints(int flow, uint state, out IntPtr devices);
  [PreserveSig] int GetDefaultAudioEndpoint(int flow, int role, out IOlangaDevice device);
}
[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IOlangaDevice {
  [PreserveSig] int Activate(ref Guid iid, uint context, IntPtr parameters, [MarshalAs(UnmanagedType.IUnknown)] out object endpoint);
}
[ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IOlangaEndpointVolume {
  [PreserveSig] int RegisterControlChangeNotify(IntPtr callback);
  [PreserveSig] int UnregisterControlChangeNotify(IntPtr callback);
  [PreserveSig] int GetChannelCount(out uint channels);
  [PreserveSig] int SetMasterVolumeLevel(float level, ref Guid context);
  [PreserveSig] int SetMasterVolumeLevelScalar(float level, ref Guid context);
  [PreserveSig] int GetMasterVolumeLevel(out float level);
  [PreserveSig] int GetMasterVolumeLevelScalar(out float level);
  [PreserveSig] int SetChannelVolumeLevel(uint channel, float level, ref Guid context);
  [PreserveSig] int SetChannelVolumeLevelScalar(uint channel, float level, ref Guid context);
  [PreserveSig] int GetChannelVolumeLevel(uint channel, out float level);
  [PreserveSig] int GetChannelVolumeLevelScalar(uint channel, out float level);
  [PreserveSig] int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid context);
  [PreserveSig] int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
}
public sealed class OlangaVolumeState {
  public double Level { get; set; }
  public bool Muted { get; set; }
}
public sealed class OlangaSystemAudio : IDisposable {
  private IOlangaDeviceEnumerator enumerator;
  private IOlangaDevice device;
  private IOlangaEndpointVolume endpoint;
  public OlangaSystemAudio() {
    try {
      enumerator = (IOlangaDeviceEnumerator)new OlangaDeviceEnumerator();
      Marshal.ThrowExceptionForHR(enumerator.GetDefaultAudioEndpoint(0, 1, out device));
      Guid iid = typeof(IOlangaEndpointVolume).GUID;
      object instance;
      Marshal.ThrowExceptionForHR(device.Activate(ref iid, 23, IntPtr.Zero, out instance));
      endpoint = (IOlangaEndpointVolume)instance;
    } catch { Dispose(); throw; }
  }
  public OlangaVolumeState Read() {
    float level; bool muted;
    Marshal.ThrowExceptionForHR(endpoint.GetMasterVolumeLevelScalar(out level));
    Marshal.ThrowExceptionForHR(endpoint.GetMute(out muted));
    return new OlangaVolumeState { Level = Math.Round(level * 100.0, 2), Muted = muted };
  }
  public void SetLevel(double level) { SetLevel(level, true); }
  public void SetLevel(double level, bool unmute) {
    if (Double.IsNaN(level) || Double.IsInfinity(level) || level < 0 || level > 100) throw new ArgumentOutOfRangeException("level");
    Guid context = Guid.Empty;
    Marshal.ThrowExceptionForHR(endpoint.SetMasterVolumeLevelScalar((float)(level / 100.0), ref context));
    if (unmute && level > 0) Marshal.ThrowExceptionForHR(endpoint.SetMute(false, ref context));
  }
  public void SetMuted(bool muted) {
    Guid context = Guid.Empty;
    Marshal.ThrowExceptionForHR(endpoint.SetMute(muted, ref context));
  }
  public void Dispose() {
    if (endpoint != null) { Marshal.ReleaseComObject(endpoint); endpoint = null; }
    if (device != null) { Marshal.ReleaseComObject(device); device = null; }
    if (enumerator != null) { Marshal.ReleaseComObject(enumerator); enumerator = null; }
  }
}
