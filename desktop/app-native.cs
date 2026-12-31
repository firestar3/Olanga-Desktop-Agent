using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public sealed class OlangaAppWindow { public long Handle; public int ProcessId; }
public static class OlangaAppNative {
  public delegate bool EnumProc(IntPtr window, IntPtr parameter);
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct MonitorInfo { public int Size; public Rect Monitor, Work; public uint Flags; }
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback, IntPtr parameter);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumProc callback, IntPtr parameter);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr window);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int length);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr window, int command);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Rect rectangle);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr window, uint flags);
  [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int process);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern int GetApplicationUserModelId(IntPtr process, ref uint length, StringBuilder name);
  public static void UsePhysicalPixels() { try { SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch (EntryPointNotFoundException) {} }
  public static string ClassName(IntPtr window) { var text = new StringBuilder(256); GetClassName(window, text, text.Capacity); return text.ToString(); }
  public static int ProcessId(IntPtr window) { uint id; GetWindowThreadProcessId(window, out id); return (int)id; }
  public static string AppId(int id) {
    IntPtr process = OpenProcess(0x1000, false, id); if (process == IntPtr.Zero) return "";
    try { uint length = 0; if (GetApplicationUserModelId(process, ref length, null) != 122 || length > 4096) return ""; var text = new StringBuilder((int)length); return GetApplicationUserModelId(process, ref length, text) == 0 ? text.ToString() : ""; }
    finally { CloseHandle(process); }
  }
  public static OlangaAppWindow[] Windows(int[] processes, string[] classes) {
    if (processes.Length == 0) return new OlangaAppWindow[0];
    var ids = new HashSet<int>(processes); var found = new List<OlangaAppWindow>();
    EnumWindows((window, unused) => {
      if (!IsWindowVisible(window)) return true;
      if (classes.Length > 0 && Array.IndexOf(classes, ClassName(window)) < 0) return true;
      int matched = ProcessId(window);
      if (!ids.Contains(matched)) {
        matched = 0;
        EnumChildWindows(window, (child, ignored) => { int id = ProcessId(child); if (IsWindowVisible(child) && ids.Contains(id)) { matched = id; return false; } return true; }, IntPtr.Zero);
      }
      if (matched != 0) found.Add(new OlangaAppWindow { Handle = window.ToInt64(), ProcessId = matched });
      return true;
    }, IntPtr.Zero);
    return found.ToArray();
  }
  public static bool Focus(long handle) { var window = new IntPtr(handle); if (IsIconic(window)) ShowWindowAsync(window, 9); SetForegroundWindow(window); return GetForegroundWindow() == window; }
  public static Rect Bounds(long handle) { Rect bounds; if (!GetWindowRect(new IntPtr(handle), out bounds)) throw new InvalidOperationException("The app window disappeared."); return bounds; }
  public static Rect WorkArea(long handle) { var info = new MonitorInfo(); info.Size = Marshal.SizeOf(info); if (!GetMonitorInfo(MonitorFromWindow(new IntPtr(handle), 2), ref info)) throw new InvalidOperationException("The app display could not be inspected."); return info.Work; }
}
