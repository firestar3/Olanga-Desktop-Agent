using System;
using System.Diagnostics;
using System.Windows.Automation;

// Only the Spotify window the catalog just verified is eligible. This
// adapter has no generic selector, keystroke or window activation path.
internal static class SpotifyWindow
{
    private static bool Matches(int processId, long handle)
    {
        using (var process = Process.GetProcessById(processId))
        {
            return string.Equals(process.ProcessName, "Spotify", StringComparison.OrdinalIgnoreCase) &&
                process.MainWindowHandle.ToInt64() == handle;
        }
    }

    private static bool IsPlay(AutomationElement item)
    {
        var state = item.Current;
        return state.ControlType == ControlType.Button && state.IsEnabled && !state.IsOffscreen &&
            string.Equals(state.Name, "Play", StringComparison.OrdinalIgnoreCase);
    }

    internal static Action FindPlay(int processId, long handle, out string identity, out bool ambiguous)
    {
        identity = null;
        ambiguous = false;
        if (!Matches(processId, handle)) return null;
        var root = AutomationElement.FromHandle(new IntPtr(handle));
        if (root == null || root.Current.ProcessId != processId) return null;
        var matches = root.FindAll(TreeScope.Descendants, new AndCondition(
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button),
            new PropertyCondition(AutomationElement.NameProperty, "Play", PropertyConditionFlags.IgnoreCase),
            new PropertyCondition(AutomationElement.IsEnabledProperty, true),
            new PropertyCondition(AutomationElement.IsOffscreenProperty, false)));
        ambiguous = matches.Count > 1;
        if (matches.Count != 1) return null;
        var item = matches[0];
        if (!IsPlay(item)) return null;
        var id = item.GetRuntimeId();
        if (id == null || id.Length == 0) return null;
        identity = string.Join(",", id);
        object pattern;
        Action invoke;
        if (item.TryGetCurrentPattern(InvokePattern.Pattern, out pattern))
            invoke = ((InvokePattern)pattern).Invoke;
        else if (item.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern))
            invoke = ((SelectionItemPattern)pattern).Select;
        else return null;
        return () =>
        {
            if (!Matches(processId, handle) || !IsPlay(item)) throw new InvalidOperationException();
            invoke();
        };
    }
}
