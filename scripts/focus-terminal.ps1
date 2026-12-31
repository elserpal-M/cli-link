param(
    [Parameter(Mandatory = $true)][int]$RunnerProcessId,
    [Parameter(Mandatory = $true)][string]$LaunchRequestedAt,
    [Parameter(Mandatory = $true)][string]$RunnerRecordedAt,
    [string]$StartingTitle = '',
    [switch]$QuitCodex,
    [int]$CliProcessId,
    [string]$CliRecordedAt
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName WindowsBase
Add-Type -ReferencedAssemblies @('System.dll', 'System.Core.dll', [Windows.DependencyObject].Assembly.Location, [Windows.Automation.AutomationElement].Assembly.Location, [Windows.Automation.ControlType].Assembly.Location) -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using Microsoft.Win32.SafeHandles;

public static class CliLinkTerminalWindow {
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AttachConsole(uint processId);
    [DllImport("kernel32.dll")] static extern bool FreeConsole();
    [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window, uint command);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder text, int capacity);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr window, int command);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [StructLayout(LayoutKind.Sequential)] struct LastInputInfo { public uint size; public uint time; }
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInputInfo info);

    static uint InputTime() {
        var info = new LastInputInfo { size = (uint)Marshal.SizeOf(typeof(LastInputInfo)) };
        if (!GetLastInputInfo(ref info)) throw new InvalidOperationException();
        return info.time;
    }

    static bool SameOwner(IntPtr console, IntPtr target, uint processId) {
        uint actualProcessId;
        return IsWindow(console) && IsWindow(target) && GetWindow(console, 4) == target
            && GetWindowThreadProcessId(target, out actualProcessId) != 0 && actualProcessId == processId;
    }

    static bool Selected(AutomationElement tab) {
        object pattern;
        return tab.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern) && ((SelectionItemPattern)pattern).Current.IsSelected;
    }

    static bool SameElement(AutomationElement a, AutomationElement b) {
        if (a == null || b == null) return false;
        return SameId(a.GetRuntimeId(), b.GetRuntimeId());
    }

    static bool SameId(int[] left, int[] right) {
        if (left.Length != right.Length) return false;
        for (int i = 0; i < left.Length; i++) if (left[i] != right[i]) return false;
        return true;
    }

    static AutomationElement ActiveTab(AutomationElement window) {
        var tabs = window.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem));
        return ActiveTab(tabs);
    }

    static AutomationElement ActiveTab(AutomationElementCollection tabs) {
        AutomationElement selected = null;
        foreach (AutomationElement tab in tabs) if (Selected(tab)) {
            if (selected != null) return null;
            selected = tab;
        }
        return selected;
    }

    static AutomationElement MatchingContent(AutomationElement window, string startingTitle) {
        var matches = window.FindAll(TreeScope.Descendants, new AndCondition(
            new PropertyCondition(AutomationElement.ClassNameProperty, "TermControl"),
            new PropertyCondition(AutomationElement.NameProperty, startingTitle),
            new PropertyCondition(AutomationElement.IsOffscreenProperty, false)));
        if (matches.Count > 1) throw new InvalidOperationException();
        return matches.Count == 1 ? matches[0] : null;
    }

    static string SelectTab(Process runner, Process host, IntPtr console, IntPtr target, uint hostId, string startingTitle,
                            uint inputTime, Func<AutomationElement, AutomationElement, string> quit) {
        using (var mutex = new Mutex(false, "Local\\CliLinkNativeFocus-" + target.ToInt64())) {
            bool locked = false, completed = false;
            AutomationElement original = null, lastSelected = null, window = null;
            string inputChanged = quit == null ? "focus_target_changed" : "quit_input_changed";
            try {
                try { locked = mutex.WaitOne(0); } catch (AbandonedMutexException) { locked = true; }
                if (!locked) return "focus_unavailable";
                window = AutomationElement.FromHandle(target);
                var tabs = window.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem));
                original = ActiveTab(tabs);
                if (original == null) return "native_tab_focus_unavailable";
                lastSelected = original;
                var elapsed = Stopwatch.StartNew();
                AutomationElement matchedTab = null, matchedContent = null;
                // Inspect the selected content first. Other tabs are selected by their
                // live UIA object, then identified by the immutable content marker.
                for (int i = -1; i < tabs.Count; i++) {
                    if (elapsed.ElapsedMilliseconds > 3500) return "native_tab_focus_unavailable";
                    var tab = i < 0 ? original : tabs[i];
                    if (i >= 0 && SameElement(tab, original)) continue;
                    if (runner.HasExited || host.HasExited || !SameOwner(console, target, hostId)
                        || !SameElement(ActiveTab(window), lastSelected)) return "focus_target_changed";
                    if (InputTime() != inputTime) return inputChanged;
                    if (!SameElement(tab, lastSelected)) {
                        ((SelectionItemPattern)tab.GetCurrentPattern(SelectionItemPattern.Pattern)).Select();
                        lastSelected = tab;
                        Thread.Sleep(40);
                        if (!Selected(tab) || !SameElement(ActiveTab(window), tab)) return "focus_target_changed";
                    }
                    var content = MatchingContent(window, startingTitle);
                    if (content == null) continue;
                    // A manually duplicated WT tab can copy StartingTitle. Verify
                    // uniqueness across the current host before claiming identity.
                    if (matchedTab != null) return "native_tab_focus_unavailable";
                    matchedTab = tab; matchedContent = content;
                }
                if (matchedTab == null) return "native_tab_focus_unavailable";
                var currentTabs = window.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem));
                if (currentTabs.Count != tabs.Count) return "focus_target_changed";
                for (int i = 0; i < tabs.Count; i++) if (!SameElement(tabs[i], currentTabs[i])) return "focus_target_changed";
                if (runner.HasExited || host.HasExited || !SameOwner(console, target, hostId)
                    || !SameElement(ActiveTab(window), lastSelected)) return "focus_target_changed";
                if (InputTime() != inputTime) return inputChanged;
                if (!SameElement(matchedTab, lastSelected)) {
                    ((SelectionItemPattern)matchedTab.GetCurrentPattern(SelectionItemPattern.Pattern)).Select();
                    lastSelected = matchedTab;
                    Thread.Sleep(40);
                }
                if (!SameElement(MatchingContent(window, startingTitle), matchedContent)) return "focus_target_changed";
                if (quit != null) {
                    if (runner.HasExited || host.HasExited || !SameOwner(console, target, hostId)
                        || !SameElement(ActiveTab(window), matchedTab)) return "focus_target_changed";
                    if (InputTime() != inputTime) return inputChanged;
                    // Quit uses only this pane's console. No foreground keyboard input.
                    return quit(window, matchedTab);
                }
                if (InputTime() != inputTime) return inputChanged;
                SetForegroundWindow(target);
                matchedContent.SetFocus();
                Thread.Sleep(40);
                if (runner.HasExited || host.HasExited || !SameOwner(console, target, hostId) || InputTime() != inputTime
                    || !Selected(matchedTab) || !SameElement(ActiveTab(window), matchedTab)
                    || !SameElement(MatchingContent(window, startingTitle), matchedContent)) return "focus_target_changed";
                if (GetForegroundWindow() != target || !matchedContent.Current.HasKeyboardFocus) return "foreground_denied";
                completed = true;
                return "tab_focused";
            } catch {
                return "native_tab_focus_unavailable";
            } finally {
                // Do not overwrite a user selection or a moved/closed target while
                // restoring a failed search. No keyboard or terminal input is sent.
                if (locked && !completed && original != null && lastSelected != null) try {
                    if (!SameElement(original, lastSelected) && !runner.HasExited && !host.HasExited && SameOwner(console, target, hostId)
                        && SameElement(ActiveTab(window), lastSelected) && InputTime() == inputTime)
                        ((SelectionItemPattern)original.GetCurrentPattern(SelectionItemPattern.Pattern)).Select();
                } catch { }
                if (locked) mutex.ReleaseMutex();
            }
        }
    }

    // The only input this action supports is Codex's fixed double Ctrl+D quit shortcut.
    [StructLayout(LayoutKind.Explicit, Size=20)] struct KeyRecord {
        [FieldOffset(0)] public ushort eventType;
        [FieldOffset(4)] public int down;
        [FieldOffset(8)] public ushort repeat;
        [FieldOffset(10)] public ushort key;
        [FieldOffset(12)] public ushort scan;
        [FieldOffset(14)] public ushort character;
        [FieldOffset(16)] public uint modifiers;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern SafeFileHandle CreateFile(string file, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool WriteConsoleInputW(SafeFileHandle input, KeyRecord[] keys, uint count, out uint written);
    [DllImport("kernel32.dll")] static extern uint GetConsoleProcessList([Out] uint[] list, uint size);

    static string QuitCodex(Process runner, Process host, Process cli, IntPtr target, IntPtr console, uint hostId,
                            string marker, AutomationElement window, AutomationElement tab, uint lastInput,
                            System.IO.TextReader commands, System.IO.TextWriter events) {
        var tabId = tab.GetRuntimeId();
        using (var input = CreateFile("CONIN$", 0x40000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero)) {
            if (input.IsInvalid) return "quit_not_sent";
            events.WriteLine("ready"); events.Flush();
            if (commands.ReadLine() != "quit") return "quit_not_sent";
            var attached = new uint[128];
            var count = GetConsoleProcessList(attached, (uint)attached.Length);
            if (InputTime() != lastInput) return "quit_input_changed";
            if (count == 0 || count > attached.Length || Array.IndexOf(attached, (uint)runner.Id) < 0
                || Array.IndexOf(attached, (uint)cli.Id) < 0 || runner.HasExited || cli.HasExited || host.HasExited
                || !SameOwner(console, target, hostId)
                || !SameElement(ActiveTab(window), tab) || MatchingContent(window, marker) == null) return "quit_not_sent";
            var press = new KeyRecord { eventType=1, down=1, repeat=1, key=0x44, scan=0x20, character=4, modifiers=8 };
            var release = press; release.down = 0;
            uint written;
            if (InputTime() != lastInput) return "quit_input_changed";
            if (!WriteConsoleInputW(input, new [] { press, release, press, release }, 4, out written) || written != 4)
                return "quit_unconfirmed";
        }
        events.WriteLine("sent"); events.Flush();
        FreeConsole(); // A helper attached to ConPTY can itself keep the pane open.
        if (!cli.WaitForExit(4000)) return "quit_sent";
        events.WriteLine("cli_exited"); events.Flush();
        if (!runner.WaitForExit(4000)) return "quit_sent";
        var timer = Stopwatch.StartNew();
        while (timer.ElapsedMilliseconds < 1500) {
            if (InputTime() != lastInput) return "quit_sent";
            if (host.HasExited || !IsWindow(target)) return "quit_tab_closed";
            uint currentHost;
            if (GetWindowThreadProcessId(target, out currentHost) == 0 || currentHost != hostId) return "quit_sent";
            var tabs = window.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem));
            bool present = false;
            foreach (AutomationElement item in tabs) if (SameId(item.GetRuntimeId(), tabId)) { present = true; break; }
            if (!present) return "quit_tab_closed";
            Thread.Sleep(70);
        }
        return "quit_tab_retained";
    }

    public static string Show(int runnerProcessId, string launched, string recorded, string startingTitle, bool quit, int cliId, string cliAt) {
        bool attached = false;
        // Save the private parent pipes before attaching to the runner's console.
        var commands = quit ? Console.In : null; var events = quit ? Console.Out : null;
        try {
            if (runnerProcessId <= 0) return "process_identity_unconfirmed";
            var launchAt = DateTimeOffset.Parse(launched, CultureInfo.InvariantCulture).UtcDateTime;
            // JavaScript records milliseconds; include the remainder of that millisecond.
            var recordedBefore = DateTimeOffset.Parse(recorded, CultureInfo.InvariantCulture).UtcDateTime.AddMilliseconds(1);
            if (recordedBefore <= launchAt) return "process_identity_unconfirmed";
            using (var runner = Process.GetProcessById(runnerProcessId)) {
                // Keep the process object open so its PID cannot be recycled during AttachConsole.
                var runnerHandle = runner.Handle;
                var born = runner.StartTime.ToUniversalTime();
                if (runner.HasExited || born < launchAt || born >= recordedBefore) return "process_identity_unconfirmed";
                FreeConsole();
                if (!AttachConsole((uint)runnerProcessId)) return "focus_unavailable";
                attached = true;
                var console = GetConsoleWindow();
                var className = new StringBuilder(128);
                GetClassName(console, className, className.Capacity);
                if (className.ToString() != "PseudoConsoleWindow") return "focus_unavailable";
                var target = GetWindow(console, 4); // GW_OWNER follows WT's ConPTY reparenting.
                uint hostProcessId;
                if (target == IntPtr.Zero || GetWindowThreadProcessId(target, out hostProcessId) == 0) return "focus_unavailable";
                using (var host = Process.GetProcessById((int)hostProcessId)) {
                    var hostHandle = host.Handle;
                    if (!host.ProcessName.Equals("WindowsTerminal", StringComparison.OrdinalIgnoreCase)) return "focus_unavailable";
                    if (runner.HasExited || host.HasExited || !SameOwner(console, target, hostProcessId)) return "focus_target_changed";
                    if (IsIconic(target) || !IsWindowVisible(target)) {
                        ShowWindowAsync(target, 9);
                        System.Threading.Thread.Sleep(60);
                    }
                    if (runner.HasExited || host.HasExited || !SameOwner(console, target, hostProcessId)) return "focus_target_changed";
                    if (quit) {
                        if (String.IsNullOrEmpty(startingTitle) || cliId <= 0) return "quit_not_sent";
                        using (var cli = Process.GetProcessById(cliId)) {
                            var cliHandle = cli.Handle;
                            var cliBorn = cli.StartTime.ToUniversalTime();
                            if (cli.HasExited || !cli.ProcessName.Equals("codex", StringComparison.OrdinalIgnoreCase)
                                || cliBorn < born || cliBorn >= DateTimeOffset.Parse(cliAt, CultureInfo.InvariantCulture).UtcDateTime.AddMilliseconds(1))
                                return "quit_not_sent";
                            uint inputTime = InputTime();
                            return SelectTab(runner, host, console, target, hostProcessId, startingTitle, inputTime,
                                (window, tab) => QuitCodex(runner, host, cli, target, console, hostProcessId, startingTitle,
                                    window, tab, inputTime, commands, events));
                        }
                    }
                    if (!String.IsNullOrEmpty(startingTitle)) return SelectTab(runner, host, console, target, hostProcessId, startingTitle, InputTime(), null);
                    SetForegroundWindow(target);
                    System.Threading.Thread.Sleep(40);
                    if (runner.HasExited || host.HasExited || !SameOwner(console, target, hostProcessId)) return "focus_target_changed";
                    return IsWindowVisible(target) && !IsIconic(target) && GetForegroundWindow() == target ? "window_shown" : "foreground_denied";
                }
            }
        } catch {
            return "focus_unavailable";
        } finally {
            if (attached) FreeConsole();
        }
    }
}
'@
$resultCode = [CliLinkTerminalWindow]::Show($RunnerProcessId, $LaunchRequestedAt, $RunnerRecordedAt, $StartingTitle, [bool]$QuitCodex, $CliProcessId, $CliRecordedAt)
if ($QuitCodex) {
    @{ code = $resultCode } | ConvertTo-Json -Compress
    return
}
$reply = @{ shown = ($resultCode -eq 'window_shown' -or $resultCode -eq 'tab_focused'); code = $resultCode }
if ($StartingTitle) { $reply.focused = ($resultCode -eq 'tab_focused'); if ($reply.focused) { $reply.startingTitle = $StartingTitle } }
$reply | ConvertTo-Json -Compress
