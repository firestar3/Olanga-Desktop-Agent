// This assembly is built without the Windows interop or process adapter.
// All windows, process identities, monitor coordinates and effects are fake.
using System;
using System.Collections.Generic;

internal static class AppSystem
{
    internal static readonly string Mode = Environment.GetEnvironmentVariable("OLANGA_APP_SCENARIO");
    private static readonly HashSet<string> Launched = new HashSet<string>();
    private static int reads;

    internal static string Folder(Environment.SpecialFolder folder) { return @"C:\Fixture\" + folder; }
    internal static bool Exists(string file) { return Mode != "missing" && Mode != "package"; }
    internal static string Registered(string name) { return Mode == "registered" ? @"C:\Registered\" + name : null; }

    internal static int[] ProcessIds(AppTarget target)
    {
        reads++;
        if (Mode == "inspection-error") throw new Exception("private detail");
        if (Mode == "gone" || Mode == "timeout" || Mode == "missing") return new int[0];
        if (Mode == "launch" && !Launched.Contains(target.App.id)) return new int[0];
        var image = target.FileName;
        if (Mode == "registered") image = @"C:\Registered\chrome.exe";
        if (Mode == "discord") image = @"C:\Fixture\LocalApplicationData\Discord\app-1.2\Discord.exe";
        if (Mode == "lookalike") image = @"C:\Fixture\LocalApplicationData\Discord Other\Discord.exe";
        if (Mode == "package" || Mode == "spoof") image = @"C:\Fixture\Other\Notepad.exe";
        if (!target.Matches(42, image)) return new int[0];
        if (Mode == "replace" && reads > 1) return new[] { 91 };
        if (Mode == "after-restore" && OlangaAppNative.Restored) return new[] { 91 };
        if (Mode == "after-move" && OlangaAppNative.Moved) return new int[0];
        return new[] { 42 };
    }

    internal static void Launch(AppTarget target)
    {
        if (Mode == "timeout") return;
        if (Mode != "launch" || !Launched.Add(target.App.id) || !target.FileName.StartsWith(@"C:\Fixture\")) throw new Exception("bad launch");
        if (target.App.id == "discord" && target.Arguments != "--processStart Discord.exe") throw new Exception("wrong arguments");
    }
}

internal sealed class OlangaAppWindow { internal long Handle; internal int ProcessId; }

internal static class OlangaAppNative
{
    internal struct Rect { internal int Left, Top, Right, Bottom; }
    internal static bool Moved, Restored;
    private static bool maximized;
    private static int foregroundReads;
    private static Rect bounds = new Rect { Left = 0, Top = 0, Right = 400, Bottom = 300 };
    internal static void UsePhysicalPixels() { }
    internal static string AppId(int pid) { return AppSystem.Mode == "package" ? "Microsoft.WindowsNotepad_fake!App" : ""; }

    internal static OlangaAppWindow[] Windows(int[] ids, string[] classes)
    {
        if (ids.Length == 0) return new OlangaAppWindow[0];
        var window = new OlangaAppWindow { ProcessId = ids[0], Handle = 9007199254740993L };
        if (AppSystem.Mode == "multiple") return new[] { window, new OlangaAppWindow { ProcessId = ids[0], Handle = 783 } };
        if (AppSystem.Mode == "explorer" && Array.IndexOf(classes, "CabinetWClass") < 0) return new OlangaAppWindow[0];
        return new[] { window };
    }

    internal static IntPtr GetForegroundWindow()
    {
        return new IntPtr(AppSystem.Mode == "switched" && ++foregroundReads > 1 ? 999 : 123);
    }
    internal static bool Focus(long handle)
    {
        if (AppSystem.Mode == "switched" || AppSystem.Mode == "multiple") throw new Exception("focus stolen");
        return true;
    }
    internal static Rect WorkArea(long handle) { return new Rect { Left = -1601, Top = -100, Right = 0, Bottom = 780 }; }
    internal static bool IsIconic(IntPtr handle) { return AppSystem.Mode == "after-restore" && !Restored; }
    internal static bool IsZoomed(IntPtr handle) { return maximized; }
    internal static bool ShowWindowAsync(IntPtr handle, int code)
    {
        Restored = code == 9;
        maximized = code == 3;
        if (maximized) bounds = WorkArea(handle.ToInt64());
        return true;
    }

    internal static bool SetWindowPos(IntPtr handle, IntPtr after, int x, int y, int w, int h, uint flags)
    {
        Moved = true;
        if (flags != 0x0014) throw new Exception("invalid flags");
        if (AppSystem.Mode != "no-move") bounds = new Rect { Left = x, Top = y, Right = x+w, Bottom = y+h };
        return true;
    }

    internal static Rect Bounds(long handle) { return bounds; }
}
