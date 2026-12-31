using Microsoft.Win32;
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;

internal static class AppSystem
{
    internal static string Folder(Environment.SpecialFolder folder) { return Environment.GetFolderPath(folder); }
    internal static bool Exists(string file)
    {
        return file.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) && File.Exists(file);
    }

    private static readonly string[] Keys = {
        @"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\App Paths\",
        @"HKEY_LOCAL_MACHINE\Software\Microsoft\Windows\CurrentVersion\App Paths\",
        @"HKEY_LOCAL_MACHINE\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths\"
    };

    internal static string Registered(string name)
    {
        foreach (var key in Keys)
        {
            var value = Registry.GetValue(key + name, "", null) as string;
            if (String.IsNullOrWhiteSpace(value)) continue;
            var file = Environment.ExpandEnvironmentVariables(value.Trim('"'));
            if (Path.IsPathRooted(file) && Exists(file)) return Path.GetFullPath(file);
        }
        return null;
    }

    internal static int[] ProcessIds(AppTarget target)
    {
        var ids = new List<int>();
        foreach (var name in target.App.processes)
        {
            foreach (var process in Process.GetProcessesByName(name))
            {
                using (process)
                {
                    string image = null;
                    try { image = process.MainModule.FileName; }
                    catch (InvalidOperationException) { continue; }
                    catch (System.ComponentModel.Win32Exception) { /* Try packaged identity. */ }
                    if (target.Matches(process.Id, image)) ids.Add(process.Id);
                }
            }
        }
        return ids.ToArray();
    }

    internal static void Launch(AppTarget target)
    {
        var start = new ProcessStartInfo(target.FileName, target.Arguments) { UseShellExecute = true };
        using (Process.Start(start)) { }
    }
}
