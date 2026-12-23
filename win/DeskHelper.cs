using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace DeskHelper
{
    internal static class Program
    {
        private static int Main(string[] args)
        {
            if (args.Length == 0)
            {
                Console.Error.WriteLine("Usage: DeskHelper <status|unlock|unlock-worker|launch|close|power>");
                return 1;
            }
            try
            {
                if (Broker.ShouldForward(args[0].ToLowerInvariant())) return Broker.Forward(args);
                switch (args[0].ToLowerInvariant())
                {
                    case "serve": return ServerHost.Serve(args.Skip(1).ToArray());
                    case "check-limited": return ServerHost.CheckLimited(args.Skip(1).ToArray());
                    case "broker": return Broker.Run(args.Skip(1).ToArray());
                    case "status": return RunStatus();
                    case "unlock": return RunUnlockDispatcher();
                    case "unlock-worker": return RunUnlockWorker();
                    case "lock-worker": return Win32.LockWorkStation() ? 0 : 1;
                    case "launch": return RunLaunch(args.Skip(1).ToArray());
                    case "close": return RunClose(args.Skip(1).ToArray());
                    case "close-worker": return RunCloseWorker(args.Skip(1).ToArray());
                    case "power": return RunPower(args.Length > 1 ? args[1] : "");
                    default:
                        Console.Error.WriteLine("Unknown command: " + args[0]);
                        return 1;
                }
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine(ex.Message);
                return 1;
            }
        }

        private static bool IsLogonUiRunning(uint sessionId)
        {
            Process[] procs = null;
            try
            {
                procs = Process.GetProcessesByName("LogonUI");
                return procs.Any(p => (uint)p.SessionId == sessionId);
            }
            catch { return false; }
            finally
            {
                if (procs != null)
                {
                    foreach (var p in procs) { try { p.Dispose(); } catch { } }
                }
            }
        }

        private static int RunStatus()
        {
            uint sessionId = Win32.WTSGetActiveConsoleSessionId();
            bool hasSession = sessionId != 0xFFFFFFFF;
            bool hasUser = false;
            if (hasSession)
            {
                IntPtr userToken;
                if (Win32.WTSQueryUserToken(sessionId, out userToken))
                {
                    hasUser = true;
                    Win32.CloseHandle(userToken);
                }
                else if (Marshal.GetLastWin32Error() == 1314)
                {
                    hasUser = (uint)Process.GetCurrentProcess().SessionId == sessionId;
                }
            }
            bool locked = !hasUser || IsLogonUiRunning(sessionId);
            Console.WriteLine(string.Format(
                "{{\"locked\":{0},\"hasUserSession\":{1},\"sessionId\":{2}}}",
                locked ? "true" : "false", hasUser ? "true" : "false", sessionId));
            return 0;
        }

        private static int RunUnlockDispatcher()
        {
            string pin = Broker.ReadInput().TrimEnd('\r', '\n');
            if (string.IsNullOrEmpty(pin)) throw new InvalidOperationException("PIN is required on stdin.");

            uint sessionId = Win32.WTSGetActiveConsoleSessionId();
            if (sessionId == 0xFFFFFFFF) throw new InvalidOperationException("No active console session found.");

            IntPtr userTokenCheck;
            bool hasUser = Win32.WTSQueryUserToken(sessionId, out userTokenCheck);
            if (hasUser) Win32.CloseHandle(userTokenCheck);
            if (hasUser && !IsLogonUiRunning(sessionId)) return 0; // Already unlocked

            IntPtr currentToken;
            if (!Win32.OpenProcessToken(Process.GetCurrentProcess().Handle, Win32.TOKEN_ALL_ACCESS, out currentToken))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "OpenProcessToken failed");

            IntPtr dupToken = IntPtr.Zero;
            IntPtr readPipe = IntPtr.Zero;
            IntPtr writePipe = IntPtr.Zero;
            byte[] pinBytes = Encoding.UTF8.GetBytes(pin + "\n");

            try
            {
                if (!Win32.DuplicateTokenEx(currentToken, Win32.MAXIMUM_ALLOWED, IntPtr.Zero, Win32.SecurityIdentification, Win32.TokenPrimary, out dupToken))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "DuplicateTokenEx failed");

                if (!Win32.SetTokenInformation(dupToken, Win32.TokenSessionId, ref sessionId, sizeof(uint)))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "SetTokenInformation(TokenSessionId) failed (requires LocalSystem)");

                var sa = new Win32.SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(Win32.SECURITY_ATTRIBUTES)), bInheritHandle = true };
                if (!Win32.CreatePipe(out readPipe, out writePipe, ref sa, 0))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "CreatePipe failed");
                Win32.SetHandleInformation(writePipe, Win32.HANDLE_FLAG_INHERIT, 0);

                uint written;
                Win32.WriteFile(writePipe, pinBytes, (uint)pinBytes.Length, out written, IntPtr.Zero);
                Win32.CloseHandle(writePipe);
                writePipe = IntPtr.Zero;

                string selfExe = Process.GetCurrentProcess().MainModule.FileName;
                var si = new Win32.STARTUPINFO
                {
                    cb = Marshal.SizeOf(typeof(Win32.STARTUPINFO)),
                    lpDesktop = @"winsta0\Winlogon",
                    dwFlags = Win32.STARTF_USESTDHANDLES,
                    hStdInput = readPipe
                };

                Win32.PROCESS_INFORMATION pi;
                string cmdLine = Quote(selfExe) + " unlock-worker";
                if (!Win32.CreateProcessAsUser(dupToken, null, cmdLine, IntPtr.Zero, IntPtr.Zero, true, Win32.CREATE_NO_WINDOW, IntPtr.Zero, null, ref si, out pi))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateProcessAsUser on Winlogon failed");

                uint waitRes = Win32.WaitForSingleObject(pi.hProcess, 15000);
                uint exitCode = 1;
                if (waitRes == Win32.WAIT_TIMEOUT)
                {
                    Win32.TerminateProcess(pi.hProcess, 1);
                    Win32.CloseHandle(pi.hThread);
                    Win32.CloseHandle(pi.hProcess);
                    throw new TimeoutException("Unlock worker timed out on Winlogon.");
                }
                Win32.GetExitCodeProcess(pi.hProcess, out exitCode);
                Win32.CloseHandle(pi.hThread);
                Win32.CloseHandle(pi.hProcess);
                return (int)exitCode;
            }
            finally
            {
                Array.Clear(pinBytes, 0, pinBytes.Length);
                if (readPipe != IntPtr.Zero) Win32.CloseHandle(readPipe);
                if (writePipe != IntPtr.Zero) Win32.CloseHandle(writePipe);
                if (dupToken != IntPtr.Zero) Win32.CloseHandle(dupToken);
                Win32.CloseHandle(currentToken);
            }
        }

        private static int RunUnlockWorker()
        {
            string pin = Broker.ReadInput().TrimEnd('\r', '\n');
            if (string.IsNullOrEmpty(pin)) return 1;
            uint sessionId = (uint)Process.GetCurrentProcess().SessionId;

            IntPtr inputDesk = Win32.OpenInputDesktop(0, false, 0x01FF);
            if (inputDesk != IntPtr.Zero) Win32.SetThreadDesktop(inputDesk);

            try
            {
                // 1. Wake monitor & move cursor to center of screen
                SendMouseCenterMove();
                Thread.Sleep(450);

                // 2. Click center of screen + press Space to dismiss Windows 11 LockApp curtain
                SendMouseCenterClick();
                Thread.Sleep(250);
                SendVirtualKey(Win32.VK_SPACE);
                Thread.Sleep(1500);

                // 3. Re-attach in case input desktop switched after curtain dismissal
                IntPtr postDesk = Win32.OpenInputDesktop(0, false, 0x01FF);
                if (postDesk != IntPtr.Zero)
                {
                    Win32.SetThreadDesktop(postDesk);
                    if (inputDesk != IntPtr.Zero) Win32.CloseDesktop(inputDesk);
                    inputDesk = postDesk;
                }

                // 4. Clear any stale digits (Ctrl+A, Backspace)
                SendCtrlA();
                Thread.Sleep(80);
                SendVirtualKey(Win32.VK_BACK);
                Thread.Sleep(120);

                // 5. Send digits as native VK_0..VK_9 with hardware scan codes
                foreach (char ch in pin)
                {
                    if (ch >= '0' && ch <= '9') SendVirtualKey((ushort)ch);
                    else SendUnicodeChar(ch);
                    Thread.Sleep(75);
                }

                // 6. Windows Hello PIN auto-submits; only send Enter if LogonUI is still open
                Thread.Sleep(1400);
                if (IsLogonUiRunning(sessionId)) SendVirtualKey(Win32.VK_RETURN);
                return 0;
            }
            finally
            {
                if (inputDesk != IntPtr.Zero) Win32.CloseDesktop(inputDesk);
            }
        }

        private static void SendMouseCenterMove()
        {
            var inputs = new Win32.INPUT[1];
            inputs[0].type = Win32.INPUT_MOUSE;
            inputs[0].U.mi.dx = 32768;
            inputs[0].U.mi.dy = 32768;
            inputs[0].U.mi.dwFlags = Win32.MOUSEEVENTF_MOVE | Win32.MOUSEEVENTF_ABSOLUTE;
            Win32.SendInput(1, inputs, Marshal.SizeOf(typeof(Win32.INPUT)));
        }

        private static void SendMouseCenterClick()
        {
            var inputs = new Win32.INPUT[2];
            inputs[0].type = Win32.INPUT_MOUSE;
            inputs[0].U.mi.dx = 32768;
            inputs[0].U.mi.dy = 32768;
            inputs[0].U.mi.dwFlags = Win32.MOUSEEVENTF_MOVE | Win32.MOUSEEVENTF_ABSOLUTE | Win32.MOUSEEVENTF_LEFTDOWN;
            inputs[1].type = Win32.INPUT_MOUSE;
            inputs[1].U.mi.dx = 32768;
            inputs[1].U.mi.dy = 32768;
            inputs[1].U.mi.dwFlags = Win32.MOUSEEVENTF_MOVE | Win32.MOUSEEVENTF_ABSOLUTE | Win32.MOUSEEVENTF_LEFTUP;
            Win32.SendInput(2, inputs, Marshal.SizeOf(typeof(Win32.INPUT)));
        }

        private static void SendCtrlA()
        {
            ushort scCtrl = (ushort)Win32.MapVirtualKey(Win32.VK_CONTROL, 0);
            ushort scA = (ushort)Win32.MapVirtualKey(Win32.VK_A, 0);
            var inputs = new Win32.INPUT[4];
            inputs[0].type = Win32.INPUT_KEYBOARD; inputs[0].U.ki.wVk = Win32.VK_CONTROL; inputs[0].U.ki.wScan = scCtrl;
            inputs[1].type = Win32.INPUT_KEYBOARD; inputs[1].U.ki.wVk = Win32.VK_A; inputs[1].U.ki.wScan = scA;
            inputs[2].type = Win32.INPUT_KEYBOARD; inputs[2].U.ki.wVk = Win32.VK_A; inputs[2].U.ki.wScan = scA; inputs[2].U.ki.dwFlags = Win32.KEYEVENTF_KEYUP;
            inputs[3].type = Win32.INPUT_KEYBOARD; inputs[3].U.ki.wVk = Win32.VK_CONTROL; inputs[3].U.ki.wScan = scCtrl; inputs[3].U.ki.dwFlags = Win32.KEYEVENTF_KEYUP;
            Win32.SendInput(4, inputs, Marshal.SizeOf(typeof(Win32.INPUT)));
        }

        private static void SendVirtualKey(ushort vk)
        {
            ushort sc = (ushort)Win32.MapVirtualKey(vk, 0);
            var inputs = new Win32.INPUT[2];
            inputs[0].type = Win32.INPUT_KEYBOARD; inputs[0].U.ki.wVk = vk; inputs[0].U.ki.wScan = sc;
            inputs[1].type = Win32.INPUT_KEYBOARD; inputs[1].U.ki.wVk = vk; inputs[1].U.ki.wScan = sc; inputs[1].U.ki.dwFlags = Win32.KEYEVENTF_KEYUP;
            Win32.SendInput(2, inputs, Marshal.SizeOf(typeof(Win32.INPUT)));
        }

        private static void SendUnicodeChar(char ch)
        {
            var inputs = new Win32.INPUT[2];
            inputs[0].type = Win32.INPUT_KEYBOARD; inputs[0].U.ki.wScan = ch; inputs[0].U.ki.dwFlags = Win32.KEYEVENTF_UNICODE;
            inputs[1].type = Win32.INPUT_KEYBOARD; inputs[1].U.ki.wScan = ch; inputs[1].U.ki.dwFlags = Win32.KEYEVENTF_UNICODE | Win32.KEYEVENTF_KEYUP;
            Win32.SendInput(2, inputs, Marshal.SizeOf(typeof(Win32.INPUT)));
        }
        private static string ExpandForUser(IntPtr userToken, string input)
        {
            if (string.IsNullOrEmpty(input) || !input.Contains("%")) return input;
            var sb = new StringBuilder(4096);
            if (!Win32.ExpandEnvironmentStringsForUser(userToken, input, sb, sb.Capacity))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "ExpandEnvironmentStringsForUser failed");
            return sb.ToString();
        }

        private static void SpawnInUserSession(string target, string[] rawArgs, string workingDir, bool isShellTarget, int waitMs = 0, bool noWindow = false)
        {
            uint sessionId = Win32.WTSGetActiveConsoleSessionId();
            if (sessionId == 0xFFFFFFFF) throw new InvalidOperationException("No active user desktop session.");

            IntPtr userToken;
            if (!Win32.WTSQueryUserToken(sessionId, out userToken))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "Desktop is locked or no user is signed in.");

            IntPtr envBlock = IntPtr.Zero;
            try
            {
                Win32.CreateEnvironmentBlock(out envBlock, userToken, false);
                // Expand against the real user token BEFORE quoting
                string expandedTarget = ExpandForUser(userToken, target);
                string expandedCwd = string.IsNullOrEmpty(workingDir) ? null : ExpandForUser(userToken, workingDir);
                var expandedArgs = (rawArgs ?? new string[0]).Select(a => ExpandForUser(userToken, a)).ToArray();

                string cmdLine;
                if (isShellTarget)
                {
                    cmdLine = Quote(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe")) + " " + Quote(expandedTarget);
                }
                else
                {
                    var parts = new List<string> { Quote(expandedTarget) };
                    parts.AddRange(expandedArgs.Select(Quote));
                    cmdLine = string.Join(" ", parts);
                }

                var si = new Win32.STARTUPINFO { cb = Marshal.SizeOf(typeof(Win32.STARTUPINFO)), lpDesktop = @"winsta0\Default" };
                Win32.PROCESS_INFORMATION pi;
                uint flags = envBlock != IntPtr.Zero ? Win32.CREATE_UNICODE_ENVIRONMENT : 0;
                if (noWindow) flags |= Win32.CREATE_NO_WINDOW;
                if (!Win32.CreateProcessAsUser(userToken, null, cmdLine, IntPtr.Zero, IntPtr.Zero, false, flags, envBlock, expandedCwd, ref si, out pi))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "Failed to launch app in user session.");

                if (waitMs > 0) Win32.WaitForSingleObject(pi.hProcess, (uint)waitMs);
                Win32.CloseHandle(pi.hThread);
                Win32.CloseHandle(pi.hProcess);
            }
            finally
            {
                if (envBlock != IntPtr.Zero) Win32.DestroyEnvironmentBlock(envBlock);
                Win32.CloseHandle(userToken);
            }
        }

        private static int RunClose(string[] procNames)
        {
            if (procNames == null || procNames.Length == 0) return 0;
            var workerArgs = new[] { "close-worker" }.Concat(procNames).ToArray();
            SpawnInUserSession(Process.GetCurrentProcess().MainModule.FileName, workerArgs, null, false, 5000, true);
            return 0;
        }

        private static int RunCloseWorker(string[] procNames)
        {
            if (procNames == null || procNames.Length == 0) return 0;
            uint mySession = (uint)Process.GetCurrentProcess().SessionId;
            var targetPids = new HashSet<uint>();
            var matched = new List<Process>();
            try
            {
                foreach (string raw in procNames)
                {
                    string name = Path.GetFileNameWithoutExtension(raw ?? "").Trim();
                    if (string.IsNullOrEmpty(name)) continue;
                    try
                    {
                        foreach (var p in Process.GetProcessesByName(name))
                        {
                            try
                            {
                                if ((uint)p.SessionId == mySession) { targetPids.Add((uint)p.Id); matched.Add(p); }
                                else p.Dispose();
                            }
                            catch { try { p.Dispose(); } catch { } }
                        }
                    }
                    catch { }
                }
                var postedPids = new HashSet<uint>();
                if (targetPids.Count > 0)
                {
                    Win32.EnumWindows((hWnd, lParam) =>
                    {
                        uint pid;
                        Win32.GetWindowThreadProcessId(hWnd, out pid);
                        if (targetPids.Contains(pid) && Win32.IsWindowVisible(hWnd))
                        {
                            Win32.PostMessage(hWnd, Win32.WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
                            postedPids.Add(pid);
                        }
                        return true;
                    }, IntPtr.Zero);
                }
                foreach (var p in matched)
                {
                    try { if (!postedPids.Contains((uint)p.Id)) p.CloseMainWindow(); } catch { }
                }
            }
            finally { foreach (var p in matched) { try { p.Dispose(); } catch { } } }
            return 0;
        }

        private static int RunLaunch(string[] args)
        {
            string cwd = null;
            int idx = 0;
            while (idx < args.Length)
            {
                if (args[idx] == "--cwd" && idx + 1 < args.Length) { cwd = args[idx + 1]; idx += 2; }
                else if (args[idx] == "--") { idx++; break; }
                else break;
            }
            if (idx >= args.Length) throw new InvalidOperationException("Missing launch target.");

            string target = args[idx];
            var rest = args.Skip(idx + 1).ToArray();
            bool isShellTarget =
                (target.Contains(":") && !(target.Length > 2 && target[1] == ':' && (target[2] == '\\' || target[2] == '/'))) ||
                target.EndsWith(".lnk", StringComparison.OrdinalIgnoreCase) ||
                target.EndsWith(".url", StringComparison.OrdinalIgnoreCase) ||
                target.EndsWith(".appref-ms", StringComparison.OrdinalIgnoreCase);

            SpawnInUserSession(target, rest, cwd, isShellTarget);
            return 0;
        }

        private static void EnableShutdownPrivilege()
        {
            IntPtr token;
            if (!Win32.OpenProcessToken(Process.GetCurrentProcess().Handle, Win32.TOKEN_ADJUST_PRIVILEGES | Win32.TOKEN_QUERY, out token))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "OpenProcessToken failed");
            try
            {
                Win32.LUID luid;
                if (!Win32.LookupPrivilegeValue(null, "SeShutdownPrivilege", out luid))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "LookupPrivilegeValue(SeShutdownPrivilege) failed");
                var tp = new Win32.TOKEN_PRIVILEGES
                {
                    PrivilegeCount = 1,
                    Privileges = new Win32.LUID_AND_ATTRIBUTES { Luid = luid, Attributes = Win32.SE_PRIVILEGE_ENABLED }
                };
                if (!Win32.AdjustTokenPrivileges(token, false, ref tp, 0, IntPtr.Zero, IntPtr.Zero))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "AdjustTokenPrivileges failed");
            }
            finally { Win32.CloseHandle(token); }
        }

        private static void RunShutdownExe(string args)
        {
            using (var p = Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "shutdown.exe"), args) { CreateNoWindow = true, UseShellExecute = false }))
            {
                if (p == null) throw new InvalidOperationException("Failed to start shutdown.exe");
                p.WaitForExit(3000);
                if (p.HasExited && p.ExitCode != 0)
                    throw new InvalidOperationException("shutdown.exe exited with code " + p.ExitCode);
            }
        }
        private static int RunPower(string action)
        {
            switch (action.ToLowerInvariant())
            {
                case "lock":
                    SpawnInUserSession(Process.GetCurrentProcess().MainModule.FileName, new[] { "lock-worker" }, null, false, 0, true);
                    return 0;
                case "sleep":
                    Thread.Sleep(300);
                    EnableShutdownPrivilege();
                    if (!Win32.SetSuspendState(false, false, false))
                        throw new Win32Exception(Marshal.GetLastWin32Error(), "SetSuspendState failed");
                    return 0;
                case "restart":
                    RunShutdownExe("/r /t 2 /c \"DeskDeck remote restart\"");
                    return 0;
                case "shutdown":
                    RunShutdownExe("/s /t 2 /c \"DeskDeck remote shutdown\"");
                    return 0;
                default:
                    throw new InvalidOperationException("Unknown power action: " + action);
            }
        }

        // Proper Windows CommandLineToArgvW quoting (handles spaces, quotes, and trailing backslashes)
        internal static string Quote(string arg)
        {
            if (string.IsNullOrEmpty(arg)) return "\"\"";
            var sb = new StringBuilder();
            sb.Append('"');
            int backslashes = 0;
            foreach (char c in arg)
            {
                if (c == '\\') { backslashes++; }
                else if (c == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                }
                else
                {
                    if (backslashes > 0) { sb.Append('\\', backslashes); backslashes = 0; }
                    sb.Append(c);
                }
            }
            if (backslashes > 0) sb.Append('\\', backslashes * 2);
            sb.Append('"');
            return sb.ToString();
        }
    }
}