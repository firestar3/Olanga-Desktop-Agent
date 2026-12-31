using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

// One command at a time. The parent can switch back to the script only
// before sending input, or on an explicit pre-dispatch handoff.
internal sealed class AppHost
{
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    private static readonly Dictionary<string, AppSpec> Catalog = new Dictionary<string, AppSpec>(StringComparer.Ordinal);
    private long id;
    private AppSpec app;
    private string layout;
    private int expectedPid;
    private long expectedHandle;
    private int startupTimeout;
    private bool dispatched;

    private static string LoadCatalog()
    {
        string contents;
        using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("Olanga.Catalog.json"))
        using (var reader = new StreamReader(stream, Encoding.UTF8)) contents = reader.ReadToEnd();
        foreach (var item in Json.Deserialize<AppSpec[]>(contents)) Catalog.Add(item.id, item);
        using (var hash = SHA256.Create())
            return BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(contents))).Replace("-", "").ToLowerInvariant();
    }

    private static void Send(object value) { Console.WriteLine(Json.Serialize(value)); }
    private void Dispatch()
    {
        dispatched = true;
        Send(new { id, @event = "dispatched" });
    }

    private object Failure(string status, string message)
    {
        return new { ok = false, verified = false, appId = app.id, status, message, dispatched };
    }

    private object Changed()
    {
        return Failure("window-changed", "The " + app.name + " window changed. Check its current position before trying again.");
    }

    private object Open(AppTarget target, OlangaAppWindow[] windows, IntPtr original)
    {
        var already = windows.Length != 0;
        if (!already)
        {
            if (target.FileName == null)
            {
                // Only the original adapter resolves Windows Start menu package entries.
                if (app.packages != null) return null;
                return Failure("missing-app", app.name + " is not installed at a known launch target.");
            }
            Dispatch();
            AppSystem.Launch(target);
            var launch = Stopwatch.StartNew();
            do
            {
                windows = target.Windows();
                if (windows.Length > 0) break;
                Thread.Sleep(100);
            } while (launch.ElapsedMilliseconds < startupTimeout);
            if (windows.Length == 0)
                return Failure("window-timeout", "I launched " + app.name + ", but its expected window did not appear.");
        }
        var window = windows[0];
        var focused = false;
        var message = app.name + " is open.";
        if (windows.Length == 1)
        {
            if (!target.Same(window)) return Changed();
            var foreground = OlangaAppNative.GetForegroundWindow();
            if (foreground == original || foreground.ToInt64() == window.Handle)
            {
                if (!dispatched) Dispatch();
                focused = OlangaAppNative.Focus(window.Handle);
            }
            if (!focused) message += " Windows kept the current app in front.";
        }
        else message += " It has multiple windows open.";
        return new {
            ok = true, verified = true, appId = app.id, status = already ? "already-open" : "opened",
            message, processId = window.ProcessId, windowHandle = window.Handle.ToString(),
            windowCount = windows.Length, alreadyOpen = already, focused, dispatched
        };
    }

    private object Arrange(AppTarget target, OlangaAppWindow[] windows)
    {
        if (windows.Length == 0)
            return Failure("missing-window", app.name + " has no verified open window to arrange.");
        if (windows.Length != 1)
            return Failure("ambiguous-window", app.name + " has multiple windows. Keep only the window you want to arrange open, then try again.");
        var window = windows[0];
        if (expectedPid != 0 && (expectedPid != window.ProcessId || expectedHandle != window.Handle)) return Changed();
        var handle = new IntPtr(window.Handle);
        var work = OlangaAppNative.WorkArea(window.Handle);
        var split = work.Left + (work.Right - work.Left) / 2;
        var x = layout == "right" ? split : work.Left;
        var right = layout == "right" ? work.Right : split;
        if (!target.Same(window)) return Changed();
        Dispatch();
        if (layout == "maximize") OlangaAppNative.ShowWindowAsync(handle, 3);
        else
        {
            if (OlangaAppNative.IsIconic(handle) || OlangaAppNative.IsZoomed(handle))
            {
                OlangaAppNative.ShowWindowAsync(handle, 9);
                var restoring = Stopwatch.StartNew();
                while (OlangaAppNative.IsIconic(handle) || OlangaAppNative.IsZoomed(handle))
                {
                    if (restoring.ElapsedMilliseconds >= 1000)
                        return Failure("layout-unverified", "Windows did not restore " + app.name + ".");
                    Thread.Sleep(20);
                }
            }
            if (!target.Same(window)) return Changed();
            OlangaAppNative.SetWindowPos(handle, IntPtr.Zero, x, work.Top, right - x, work.Bottom - work.Top, 0x0014);
        }
        var check = Stopwatch.StartNew();
        do
        {
            if (!target.Same(window)) return Changed();
            var b = OlangaAppNative.Bounds(window.Handle);
            bool confirmed = !OlangaAppNative.IsIconic(handle) && (layout == "maximize"
                ? OlangaAppNative.IsZoomed(handle)
                : Math.Abs(b.Left - x) <= 2 && Math.Abs(b.Top - work.Top) <= 2 &&
                  Math.Abs(b.Right - right) <= 2 && Math.Abs(b.Bottom - work.Bottom) <= 2);
            if (confirmed && b.Right > b.Left && b.Bottom > b.Top)
            {
                return new {
                    ok = true, verified = true, appId = app.id, status = "arranged", layout,
                    message = app.name + (layout == "maximize" ? " is maximized." : " is arranged on the " + layout + "."),
                    processId = window.ProcessId, windowHandle = window.Handle.ToString(), windowCount = 1,
                    bounds = new { left = b.Left, top = b.Top, right = b.Right, bottom = b.Bottom }, dispatched
                };
            }
            Thread.Sleep(50);
        } while (check.ElapsedMilliseconds < 2000);
        return Failure("layout-unverified", "Windows did not confirm the requested layout for " + app.name + ".");
    }

    private bool Parse(string line, long last)
    {
        var parts = line.Split('\t');
        var culture = CultureInfo.InvariantCulture;
        if (parts.Length != 7 || !long.TryParse(parts[0], NumberStyles.None, culture, out id) || id <= last ||
            !Catalog.TryGetValue(parts[2], out app) ||
            !int.TryParse(parts[4], NumberStyles.None, culture, out expectedPid) ||
            !long.TryParse(parts[5], NumberStyles.None, culture, out expectedHandle) ||
            !int.TryParse(parts[6], NumberStyles.None, culture, out startupTimeout) ||
            startupTimeout < 100 || startupTimeout > 12000 || (expectedPid == 0) != (expectedHandle == 0)) return false;
        layout = parts[3];
        if (parts[1] == "open") return layout == "-" && expectedPid == 0;
        return parts[1] == "arrange" && (layout == "left" || layout == "right" || layout == "maximize");
    }

    private void Run()
    {
        object result;
        try
        {
            var original = OlangaAppNative.GetForegroundWindow();
            var target = new AppTarget(app);
            var windows = target.Windows();
            result = layout == "-" ? Open(target, windows, original) : Arrange(target, windows);
        }
        catch
        {
            result = dispatched ? Failure("helper-error", "Windows could not confirm the change to " + app.name + ".") : null;
        }
        if (result == null && !dispatched) Send(new { id, @event = "handoff" });
        else Send(new { id, result });
    }

    public static int Main()
    {
        Thread.CurrentThread.CurrentCulture = CultureInfo.InvariantCulture;
        Console.WriteLine("OLANGA_APPS_V1 " + LoadCatalog());
        long last = 0;
        string line;
        while ((line = Console.ReadLine()) != null)
        {
            var command = new AppHost();
            if (line.Length > 128 || !command.Parse(line, last)) return 1;
            if (last == 0) OlangaAppNative.UsePhysicalPixels();
            last = command.id;
            command.Run();
        }
        return 0;
    }
}
