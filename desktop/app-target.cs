using System;
using System.Collections.Generic;
using System.IO;

// Only the catalog embedded by the Windows build can supply a launch
// target, process image, package identity or argument. Pipe input selects
// an ID from this table and never becomes a path or a process argument.
internal sealed class AppSpec
{
    public string id { get; set; }
    public string name { get; set; }
    public string[] processes { get; set; }
    public string[] appPaths { get; set; }
    public string[] packages { get; set; }
    public string[] windowClasses { get; set; }
    public Location[] paths { get; set; }
    public Location[] processRoots { get; set; }

    internal sealed class Location
    {
        public string root { get; set; }
        public string path { get; set; }
        public string[] args { get; set; }

        public string FullPath()
        {
            Environment.SpecialFolder folder;
            switch (root)
            {
                case "System": folder = Environment.SpecialFolder.System; break;
                case "Windows": folder = Environment.SpecialFolder.Windows; break;
                case "AppData": folder = Environment.SpecialFolder.ApplicationData; break;
                case "LocalAppData": folder = Environment.SpecialFolder.LocalApplicationData; break;
                case "ProgramFiles": folder = Environment.SpecialFolder.ProgramFiles; break;
                case "ProgramFilesX86": folder = Environment.SpecialFolder.ProgramFilesX86; break;
                default: throw new InvalidDataException("Unknown catalog root");
            }
            var parent = AppSystem.Folder(folder);
            if (String.IsNullOrEmpty(parent)) return null;
            return Path.GetFullPath(Path.Combine(parent, path));
        }
    }
}

internal sealed class AppTarget
{
    internal readonly AppSpec App;
    internal readonly string FileName;
    internal readonly string Arguments = "";
    private readonly HashSet<string> images = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    private readonly List<string> roots = new List<string>();

    internal AppTarget(AppSpec app)
    {
        App = app;
        foreach (var file in app.appPaths ?? new string[0])
        {
            var registered = AppSystem.Registered(file);
            if (String.IsNullOrEmpty(registered)) continue;
            FileName = registered;
            images.Add(registered);
            break;
        }
        foreach (var path in app.paths)
        {
            var file = path.FullPath();
            if (String.IsNullOrEmpty(file)) continue;
            images.Add(file);
            if (FileName == null && AppSystem.Exists(file))
            {
                FileName = file;
                Arguments = String.Join(" ", path.args ?? new string[0]);
            }
        }
        foreach (var path in app.processRoots ?? new AppSpec.Location[0])
        {
            var root = path.FullPath();
            if (root != null) roots.Add(root.TrimEnd('\\') + "\\");
        }
    }

    internal bool Matches(int pid, string image)
    {
        if (!String.IsNullOrEmpty(image))
        {
            if (images.Contains(image)) return true;
            foreach (var root in roots)
                if (image.StartsWith(root, StringComparison.OrdinalIgnoreCase)) return true;
        }
        if (App.packages == null) return false;
        var package = OlangaAppNative.AppId(pid);
        foreach (var family in App.packages)
            if (package.StartsWith(family + "_", StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    internal OlangaAppWindow[] Windows()
    {
        var ids = AppSystem.ProcessIds(this);
        return OlangaAppNative.Windows(ids, App.windowClasses ?? new string[0]);
    }

    internal bool Same(OlangaAppWindow expected)
    {
        var current = Windows();
        return current.Length == 1 && current[0].Handle == expected.Handle && current[0].ProcessId == expected.ProcessId;
    }
}
