using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;

namespace DeskHelper
{
    // The web server runs from an editable folder with normal user rights. The few actions that need
    // LocalSystem (unlock, launch into the desktop session, power) go through this pipe to a copy of
    // DeskHelper.exe that lives in an admin-owned folder.
    internal static class Broker
    {
        private const string PipeName = "DeskDeckBroker";
        private const int Workers = 6;
        private const int MaxArgs = 64;
        private const int MaxChars = 8192;
        private const int MaxUnlocks = 3;
        private const int ConnectTimeoutMs = 4000;
        private const int ChildTimeoutMs = 25000;
        private static readonly TimeSpan UnlockWindow = TimeSpan.FromMinutes(5);
        private static readonly string[] Verbs = { "status", "unlock", "launch", "close", "power" };
        private static readonly SecurityIdentifier SystemSid = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
        private static readonly List<DateTime> UnlockTimes = new List<DateTime>();
        private static readonly object UnlockLock = new object();

        private sealed class Reply
        {
            public int Code;
            public string Out = "";
            public string Err = "";
            public static Reply Fail(string message) { return new Reply { Code = 1, Err = message }; }
        }

        public static bool ShouldForward(string verb)
        {
            return Environment.GetEnvironmentVariable("DESKDECK_BROKER") == "1" && Verbs.Contains(verb);
        }

        // Console.In would decode with the old DOS code page and break passwords with accented letters.
        public static string ReadInput()
        {
            using (var reader = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8)) return reader.ReadToEnd();
        }

        // ---- Client side (runs as the desktop user) ----

        public static int Forward(string[] args)
        {
            string input = args[0].ToLowerInvariant() == "unlock" ? ReadInput() : "";
            using (var pipe = new NamedPipeClientStream(".", PipeName, PipeAccessRights.ReadWrite, PipeOptions.None,
                TokenImpersonationLevel.Identification, HandleInheritability.None))
            {
                try { pipe.Connect(ConnectTimeoutMs); }
                catch (TimeoutException) { throw new InvalidOperationException("The DeskDeck Broker task is not running. Re-run scripts/install-startup.ps1 as Administrator."); }

                // Another program could have created a pipe with this name first: only talk to LocalSystem.
                if (!IsOwnedBySystem(pipe)) throw new InvalidOperationException("The DeskDeck Broker pipe is not owned by Windows. Request refused.");

                var writer = new BinaryWriter(pipe, Encoding.UTF8);
                writer.Write(args.Length);
                foreach (string a in args) writer.Write(a);
                writer.Write(input);
                writer.Flush();

                var reader = new BinaryReader(pipe, Encoding.UTF8);
                int code = reader.ReadInt32();
                Console.Out.Write(reader.ReadString());
                Console.Error.Write(reader.ReadString());
                return code;
            }
        }

        // ---- Broker side (runs as LocalSystem) ----

        public static int Run(string[] args)
        {
            if (args.Length != 2 || args[0] != "--owner") throw new InvalidOperationException("Usage: DeskHelper broker --owner <SID>");
            if (!WindowsIdentity.GetCurrent().IsSystem) throw new InvalidOperationException("The broker must run as LocalSystem.");
            var owner = new SecurityIdentifier(args[1]);

            // Created here first, so a pipe that someone else already holds stops the task with an error.
            var first = CreatePipe(owner);
            if (!IsOwnedBySystem(first)) throw new InvalidOperationException("Pipe name is already in use by another account.");

            for (int i = 1; i < Workers; i++)
            {
                var t = new Thread(() => Serve(null, owner)) { IsBackground = true };
                t.Start();
            }
            Serve(first, owner);
            return 0;
        }

        private static NamedPipeServerStream CreatePipe(SecurityIdentifier owner)
        {
            var acl = new PipeSecurity();
            acl.SetAccessRuleProtection(true, false);
            acl.SetOwner(SystemSid);
            acl.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null), PipeAccessRights.FullControl, AccessControlType.Deny));
            acl.AddAccessRule(new PipeAccessRule(SystemSid, PipeAccessRights.FullControl, AccessControlType.Allow));
            acl.AddAccessRule(new PipeAccessRule(owner, PipeAccessRights.ReadWrite, AccessControlType.Allow));
            return new NamedPipeServerStream(PipeName, PipeDirection.InOut, Workers, PipeTransmissionMode.Byte, PipeOptions.None, 4096, 4096, acl);
        }

        private static bool IsOwnedBySystem(PipeStream pipe)
        {
            return SystemSid.Equals(pipe.GetAccessControl().GetOwner(typeof(SecurityIdentifier)));
        }

        private static void Serve(NamedPipeServerStream ready, SecurityIdentifier owner)
        {
            while (true)
            {
                try
                {
                    using (var pipe = ready ?? CreatePipe(owner))
                    {
                        ready = null;
                        pipe.WaitForConnection();
                        HandleClient(pipe, owner);
                    }
                }
                catch (Exception) { Thread.Sleep(200); } // Client went away or sent garbage: serve the next one
            }
        }

        private static void HandleClient(NamedPipeServerStream pipe, SecurityIdentifier owner)
        {
            var reader = new BinaryReader(pipe, Encoding.UTF8);
            int count = reader.ReadInt32();
            if (count < 1 || count > MaxArgs) return;
            var args = new string[count];
            for (int i = 0; i < count; i++) args[i] = reader.ReadString();
            string input = reader.ReadString();

            Reply reply;
            if (input.Length > MaxChars || args.Sum(a => a.Length) > MaxChars) reply = Reply.Fail("Request is too long.");
            else
            {
                try { reply = Handle(args, input, owner); }
                catch (Exception ex) { reply = Reply.Fail(ex.Message); }
            }

            var writer = new BinaryWriter(pipe, Encoding.UTF8);
            writer.Write(reply.Code);
            writer.Write(reply.Out);
            writer.Write(reply.Err);
            writer.Flush();
            pipe.WaitForPipeDrain();
        }

        private static Reply Handle(string[] args, string input, SecurityIdentifier owner)
        {
            string verb = args[0].ToLowerInvariant();
            if (!Verbs.Contains(verb)) return Reply.Fail("Command not allowed: " + args[0]);
            args[0] = verb;

            if (verb == "status")
            {
                Reply status = RunSelf(args, "");
                if (status.Out.Contains("\"locked\":false")) { lock (UnlockLock) UnlockTimes.Clear(); }
                return status;
            }

            SecurityIdentifier consoleUser = GetConsoleUser();
            bool touchesDesktop = verb == "launch" || verb == "close" ||
                (verb == "power" && args.Length > 1 && args[1].ToLowerInvariant() == "lock");
            if (touchesDesktop && consoleUser == null) return Reply.Fail("Desktop is locked or no user is signed in.");
            if ((touchesDesktop || verb == "unlock") && consoleUser != null && !consoleUser.Equals(owner))
                return Reply.Fail("Another Windows user is signed in at the PC.");

            if (verb == "unlock")
            {
                Reply before = RunSelf(new[] { "status" }, "");
                if (before.Out.Contains("\"locked\":false")) return new Reply();
                lock (UnlockLock)
                {
                    DateTime now = DateTime.UtcNow;
                    UnlockTimes.RemoveAll(t => now - t > UnlockWindow);
                    if (UnlockTimes.Count >= MaxUnlocks) return Reply.Fail("Too many unlock attempts. Wait a few minutes before retrying.");
                    UnlockTimes.Add(now);
                }
            }
            return RunSelf(args, input);
        }

        private static SecurityIdentifier GetConsoleUser()
        {
            uint sessionId = Win32.WTSGetActiveConsoleSessionId();
            IntPtr token;
            if (sessionId == 0xFFFFFFFF || !Win32.WTSQueryUserToken(sessionId, out token)) return null;
            try { using (var id = new WindowsIdentity(token)) return id.User; }
            finally { Win32.CloseHandle(token); }
        }

        // Each request runs in its own process, so a hang or crash cannot take the broker down.
        private static Reply RunSelf(string[] args, string input)
        {
            var info = new ProcessStartInfo(Process.GetCurrentProcess().MainModule.FileName, string.Join(" ", args.Select(Program.Quote)))
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                WorkingDirectory = AppDomain.CurrentDomain.BaseDirectory
            };
            info.EnvironmentVariables.Remove("DESKDECK_BROKER");
            using (var p = Process.Start(info))
            {
                var stdout = p.StandardOutput.ReadToEndAsync();
                var stderr = p.StandardError.ReadToEndAsync();
                byte[] bytes = Encoding.UTF8.GetBytes(input);
                p.StandardInput.BaseStream.Write(bytes, 0, bytes.Length);
                p.StandardInput.Close();
                Array.Clear(bytes, 0, bytes.Length);
                if (!p.WaitForExit(ChildTimeoutMs))
                {
                    try { p.Kill(); } catch { }
                    return Reply.Fail("The request timed out.");
                }
                return new Reply { Code = p.ExitCode, Out = stdout.Result, Err = stderr.Result };
            }
        }
    }
}
