using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;

namespace DeskHelper
{
    // Starts the editable web server with normal user rights. Task Scheduler ignores "RunLevel Limited"
    // for tasks without a stored password and hands an administrator's task the full admin token, so this
    // admin-owned copy drops the admin rights itself before any user-editable code runs.
    internal static class ServerHost
    {
        private const uint LuaToken = 0x4;
        private const int TokenOwner = 4, TokenDefaultDacl = 6, TokenIntegrityLevel = 25;
        private const uint TokenQuery = 0x8, CreateSuspended = 0x4, Synchronize = 0x100000;
        private const int MediumRid = 0x2000;

        [StructLayout(LayoutKind.Sequential)]
        private struct SidAndAttributes { public IntPtr Sid; public uint Attributes; }

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool CreateRestrictedToken(IntPtr token, uint flags, uint disableCount, IntPtr disable,
            uint deleteCount, IntPtr delete, uint restrictCount, IntPtr restrict, out IntPtr newToken);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool SetTokenInformation(IntPtr token, int infoClass, IntPtr info, int length);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, int length, out int needed);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern IntPtr CreateJobObject(IntPtr attributes, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, int length);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint ResumeThread(IntPtr thread);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateProcess(IntPtr process, uint code);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool all, uint milliseconds);

        [DllImport("ntdll.dll")]
        private static extern int NtQueryInformationProcess(IntPtr process, int infoClass, [Out] IntPtr[] info, int length, out int needed);

        public static int Serve(string[] args)
        {
            if (args.Length != 2) throw new InvalidOperationException("Usage: DeskHelper serve <run-service.cmd> <project folder>");
            IntPtr token, limited;
            if (!Win32.OpenProcessToken(Process.GetCurrentProcess().Handle, Win32.TOKEN_ALL_ACCESS, out token)) throw Failed("OpenProcessToken");
            if (!CreateRestrictedToken(token, LuaToken, 0, IntPtr.Zero, 0, IntPtr.Zero, 0, IntPtr.Zero, out limited)) throw Failed("CreateRestrictedToken");
            try
            {
                SecurityIdentifier user = WindowsIdentity.GetCurrent().User;
                // New files and processes must belong to the user, not to the Administrators group that was switched off
                SetSid(limited, TokenOwner, user, 0, false);
                SetDefaultDacl(limited, user);
                SetSid(limited, TokenIntegrityLevel, new SecurityIdentifier("S-1-16-" + MediumRid), 0x20, true);
                if (GetIntegrity(limited) > MediumRid) throw new InvalidOperationException("Could not drop administrator rights.");

                string cmd = Path.Combine(Environment.SystemDirectory, "cmd.exe");
                var si = new Win32.STARTUPINFO { cb = Marshal.SizeOf(typeof(Win32.STARTUPINFO)) };
                Win32.PROCESS_INFORMATION pi;
                if (!Win32.CreateProcessAsUser(limited, cmd, Program.Quote(cmd) + " /d /c \"" + Program.Quote(args[0]) + "\"",
                    IntPtr.Zero, IntPtr.Zero, false, Win32.CREATE_NO_WINDOW | CreateSuspended, IntPtr.Zero, args[1], ref si, out pi)) throw Failed("CreateProcessAsUser");
                // Stopping the task only ends its first process (cmd.exe, our parent). When that happens this process
                // exits too, and closing the job ends the whole server tree so nothing keeps the ports.
                IntPtr parent = OpenParent();
                IntPtr job = CreateKillOnCloseJob();
                if (job == IntPtr.Zero || !AssignProcessToJobObject(job, pi.hProcess))
                {
                    Win32Exception error = Failed("Job object setup");
                    TerminateProcess(pi.hProcess, 1);
                    throw error;
                }
                ResumeThread(pi.hThread);
                Win32.CloseHandle(pi.hThread);
                IntPtr[] waits = parent == IntPtr.Zero ? new[] { pi.hProcess } : new[] { pi.hProcess, parent };
                WaitForMultipleObjects((uint)waits.Length, waits, false, 0xFFFFFFFF);
                uint code;
                Win32.GetExitCodeProcess(pi.hProcess, out code);
                Win32.CloseHandle(job);
                return (int)code;
            }
            finally { Win32.CloseHandle(limited); Win32.CloseHandle(token); }
        }

        private static IntPtr OpenParent()
        {
            var info = new IntPtr[6]; // PROCESS_BASIC_INFORMATION; the last field is the parent process id
            int needed;
            if (NtQueryInformationProcess(Process.GetCurrentProcess().Handle, 0, info, IntPtr.Size * info.Length, out needed) != 0) return IntPtr.Zero;
            return OpenProcess(Synchronize, false, info[5].ToInt32());
        }

        private static IntPtr CreateKillOnCloseJob()
        {
            const int extendedLimitInfo = 9, size = 144, limitFlagsOffset = 16, killOnClose = 0x2000; // x64 layout
            IntPtr job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) return job;
            IntPtr info = Marshal.AllocHGlobal(size);
            try
            {
                Marshal.Copy(new byte[size], 0, info, size);
                Marshal.WriteInt32(info, limitFlagsOffset, killOnClose);
                return SetInformationJobObject(job, extendedLimitInfo, info, size) ? job : IntPtr.Zero;
            }
            finally { Marshal.FreeHGlobal(info); }
        }

        // Used by the installer: exit code 0 when the process has no administrator rights.
        public static int CheckLimited(string[] args)
        {
            IntPtr token;
            using (var p = Process.GetProcessById(int.Parse(args[0])))
                if (!Win32.OpenProcessToken(p.Handle, TokenQuery, out token)) throw Failed("OpenProcessToken");
            try { return GetIntegrity(token) <= MediumRid ? 0 : 2; }
            finally { Win32.CloseHandle(token); }
        }

        private static Win32Exception Failed(string call) { return new Win32Exception(Marshal.GetLastWin32Error(), call + " failed"); }

        private static int GetIntegrity(IntPtr token)
        {
            int size;
            GetTokenInformation(token, TokenIntegrityLevel, IntPtr.Zero, 0, out size);
            IntPtr buffer = Marshal.AllocHGlobal(size);
            try
            {
                if (!GetTokenInformation(token, TokenIntegrityLevel, buffer, size, out size)) throw Failed("GetTokenInformation");
                string sid = new SecurityIdentifier(Marshal.ReadIntPtr(buffer)).Value;
                return int.Parse(sid.Substring(sid.LastIndexOf('-') + 1));
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }

        private static void SetSid(IntPtr token, int infoClass, SecurityIdentifier sid, uint attributes, bool withAttributes)
        {
            var bytes = new byte[sid.BinaryLength];
            sid.GetBinaryForm(bytes, 0);
            var pin = GCHandle.Alloc(bytes, GCHandleType.Pinned);
            int head = withAttributes ? Marshal.SizeOf(typeof(SidAndAttributes)) : IntPtr.Size;
            IntPtr info = Marshal.AllocHGlobal(head);
            try
            {
                if (withAttributes) Marshal.StructureToPtr(new SidAndAttributes { Sid = pin.AddrOfPinnedObject(), Attributes = attributes }, info, false);
                else Marshal.WriteIntPtr(info, pin.AddrOfPinnedObject());
                if (!SetTokenInformation(token, infoClass, info, head)) throw Failed("SetTokenInformation(" + infoClass + ")");
            }
            finally { Marshal.FreeHGlobal(info); pin.Free(); }
        }

        private static void SetDefaultDacl(IntPtr token, SecurityIdentifier user)
        {
            const int genericAll = 0x10000000;
            var acl = new RawAcl(2, 2);
            acl.InsertAce(0, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, genericAll, user, false, null));
            acl.InsertAce(1, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, genericAll, new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null), false, null));
            var bytes = new byte[acl.BinaryLength];
            acl.GetBinaryForm(bytes, 0);
            var pin = GCHandle.Alloc(bytes, GCHandleType.Pinned);
            IntPtr info = Marshal.AllocHGlobal(IntPtr.Size);
            try
            {
                Marshal.WriteIntPtr(info, pin.AddrOfPinnedObject());
                if (!SetTokenInformation(token, TokenDefaultDacl, info, IntPtr.Size)) throw Failed("SetTokenInformation(default DACL)");
            }
            finally { Marshal.FreeHGlobal(info); pin.Free(); }
        }
    }
}
