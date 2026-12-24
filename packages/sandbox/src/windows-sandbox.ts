import {type ChildProcess, execFileSync, spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

export interface WindowsSandboxOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  readOnlyMounts: boolean;
}

/**
 * Self-contained C# Win32 runner compiled once via the built-in .NET Framework csc.exe:
 * - Creates a Job Object with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE so the entire process tree
 *   terminates immediately if the runner exits, times out, or is killed.
 * - Drops elevated privileges via CreateRestrictedToken(DISABLE_MAX_PRIVILEGE).
 * - In read-only mode, lowers the token integrity level to Low (S-1-16-4096), preventing writes
 *   to Medium-integrity workspace and user profile folders while allowing writes to a dedicated
 *   Low-integrity temp directory.
 */
export const WINDOWS_SANDBOX_CS = `using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;

internal static class WerkWinSandbox
{
    private const uint TOKEN_ASSIGN_PRIMARY = 0x0001;
    private const uint TOKEN_DUPLICATE = 0x0002;
    private const uint TOKEN_QUERY = 0x0008;
    private const uint TOKEN_ADJUST_DEFAULT = 0x0080;
    private const uint TOKEN_ADJUST_SESSIONID = 0x0100;
    private const uint DISABLE_MAX_PRIVILEGE = 0x1;
    private const int TokenIntegrityLevel = 25;
    private const uint SE_GROUP_INTEGRITY = 0x00000020;

    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private const uint STARTF_USESTDHANDLES = 0x00000100;
    private const int STD_INPUT_HANDLE = -10;
    private const int STD_OUTPUT_HANDLE = -11;
    private const int STD_ERROR_HANDLE = -12;
    private const uint INFINITE = 0xFFFFFFFF;

    private const int JobObjectExtendedLimitInformation = 9;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

    [StructLayout(LayoutKind.Sequential)]
    private struct SID_AND_ATTRIBUTES
    {
        public IntPtr Sid;
        public uint Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TOKEN_MANDATORY_LABEL
    {
        public SID_AND_ATTRIBUTES Label;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public uint dwX;
        public uint dwY;
        public uint dwXSize;
        public uint dwYSize;
        public uint dwXCountChars;
        public uint dwYCountChars;
        public uint dwFillAttribute;
        public uint dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool CreateRestrictedToken(
        IntPtr ExistingTokenHandle,
        uint Flags,
        uint DisableSidCount,
        IntPtr SidsToDisable,
        uint DeletePrivilegeCount,
        IntPtr PrivilegesToDelete,
        uint RestrictedSidCount,
        IntPtr SidsToRestrict,
        out IntPtr NewTokenHandle);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool ConvertStringSidToSid(string StringSid, out IntPtr Sid);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern uint GetLengthSid(IntPtr pSid);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool SetTokenInformation(
        IntPtr TokenHandle,
        int TokenInformationClass,
        IntPtr TokenInformation,
        uint TokenInformationLength);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcessAsUser(
        IntPtr hToken,
        string lpApplicationName,
        string lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(
        IntPtr hJob,
        int JobObjectInfoClass,
        ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpJobObjectInfo,
        uint cbJobObjectInfoLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int nStdHandle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr LocalFree(IntPtr hMem);

    public static int Main(string[] args)
    {
        if (args.Length < 3)
        {
            Console.Error.WriteLine("Usage: werk-win-sandbox <rw|ro> <cwd> <command>");
            return 2;
        }

        bool readOnly = string.Equals(args[0], "ro", StringComparison.OrdinalIgnoreCase);
        string cwd = args[1];
        string command = args[2];

        IntPtr hToken = IntPtr.Zero;
        IntPtr hRestricted = IntPtr.Zero;
        IntPtr hJob = IntPtr.Zero;
        IntPtr pLowSid = IntPtr.Zero;
        IntPtr pLabel = IntPtr.Zero;
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();

        try
        {
            uint access = TOKEN_ASSIGN_PRIMARY | TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT | TOKEN_ADJUST_SESSIONID;
            if (!OpenProcessToken(GetCurrentProcess(), access, out hToken))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "OpenProcessToken failed");

            if (!CreateRestrictedToken(hToken, DISABLE_MAX_PRIVILEGE, 0, IntPtr.Zero, 0, IntPtr.Zero, 0, IntPtr.Zero, out hRestricted))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateRestrictedToken failed");

            if (readOnly)
            {
                // S-1-16-4096 = Low Mandatory Level: prevents writes to Medium/High integrity paths.
                if (!ConvertStringSidToSid("S-1-16-4096", out pLowSid))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "ConvertStringSidToSid failed");

                TOKEN_MANDATORY_LABEL tml = new TOKEN_MANDATORY_LABEL();
                tml.Label.Sid = pLowSid;
                tml.Label.Attributes = SE_GROUP_INTEGRITY;

                int labelSize = Marshal.SizeOf(typeof(TOKEN_MANDATORY_LABEL));
                pLabel = Marshal.AllocHGlobal(labelSize);
                Marshal.StructureToPtr(tml, pLabel, false);

                uint totalSize = (uint)labelSize + GetLengthSid(pLowSid);
                if (!SetTokenInformation(hRestricted, TokenIntegrityLevel, pLabel, totalSize))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "SetTokenInformation(Low) failed");
            }

            hJob = CreateJobObject(IntPtr.Zero, null);
            if (hJob == IntPtr.Zero)
                throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObject failed");

            JOBOBJECT_EXTENDED_LIMIT_INFORMATION jobInfo = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            jobInfo.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if (!SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, ref jobInfo, (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "SetInformationJobObject failed");

            STARTUPINFO si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            si.dwFlags = STARTF_USESTDHANDLES;
            si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
            si.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
            si.hStdError = GetStdHandle(STD_ERROR_HANDLE);

            string comspec = Environment.GetEnvironmentVariable("ComSpec");
            if (string.IsNullOrEmpty(comspec))
                comspec = Path.Combine(Environment.SystemDirectory, "cmd.exe");

            string cmdLine = "\\"" + comspec + "\\" /d /s /c \\"" + command + "\\"";

            if (!CreateProcessAsUser(
                hRestricted,
                comspec,
                cmdLine,
                IntPtr.Zero,
                IntPtr.Zero,
                true,
                CREATE_SUSPENDED | CREATE_NO_WINDOW,
                IntPtr.Zero,
                cwd,
                ref si,
                out pi))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateProcessAsUser failed");
            }

            if (!AssignProcessToJobObject(hJob, pi.hProcess))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "AssignProcessToJobObject failed");

            if (ResumeThread(pi.hThread) == 0xFFFFFFFF)
                throw new Win32Exception(Marshal.GetLastWin32Error(), "ResumeThread failed");

            WaitForSingleObject(pi.hProcess, INFINITE);

            uint exitCode = 1;
            GetExitCodeProcess(pi.hProcess, out exitCode);
            return unchecked((int)exitCode);
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("werk-win-sandbox: " + ex.Message);
            return 1;
        }
        finally
        {
            if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
            if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
            if (hJob != IntPtr.Zero) CloseHandle(hJob);
            if (pLabel != IntPtr.Zero) Marshal.FreeHGlobal(pLabel);
            if (pLowSid != IntPtr.Zero) LocalFree(pLowSid);
            if (hRestricted != IntPtr.Zero) CloseHandle(hRestricted);
            if (hToken != IntPtr.Zero) CloseHandle(hToken);
        }
    }
}
`;

const HELPER_HASH = createHash('sha256')
  .update(WINDOWS_SANDBOX_CS)
  .digest('hex')
  .slice(0, 12);

const CSC_CANDIDATES = [
  'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
  'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
];

let cachedHelperPath: string | null | undefined;
let cachedLowTempDir: string | undefined;

function findCsc(): string | undefined {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const candidates = [
    path.join(sysRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(sysRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
    ...CSC_CANDIDATES,
  ];

  return candidates.find(p => existsSync(p));
}

function bundledHelperPath(): string | undefined {
  const fromEnv = process.env.WERK_WIN_SANDBOX_BIN;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;

  const resourcesPath = (process as NodeJS.Process & {resourcesPath?: string})
    .resourcesPath;

  if (resourcesPath) {
    const candidate = path.join(
      resourcesPath,
      'win-sandbox',
      'werk-win-sandbox.exe',
    );

    if (existsSync(candidate)) return candidate;
  }

  return undefined;
}

/**
 * Returns the path to `werk-win-sandbox.exe`, compiling it once into the temp cache
 * via the built-in .NET Framework compiler if not already bundled in resources.
 */
export function ensureWindowsSandboxHelper(): string | undefined {
  if (process.platform !== 'win32') return undefined;
  if (cachedHelperPath !== undefined) return cachedHelperPath ?? undefined;

  const bundled = bundledHelperPath();

  if (bundled) {
    cachedHelperPath = bundled;

    return bundled;
  }

  const cacheDir = path.join(tmpdir(), `werk-win-sandbox-${HELPER_HASH}`);
  const exePath = path.join(cacheDir, 'werk-win-sandbox.exe');

  if (existsSync(exePath)) {
    cachedHelperPath = exePath;

    return exePath;
  }

  const csc = findCsc();

  if (!csc) {
    cachedHelperPath = null;

    return undefined;
  }

  try {
    mkdirSync(cacheDir, {recursive: true});
    const csPath = path.join(cacheDir, 'werk-win-sandbox.cs');
    writeFileSync(csPath, WINDOWS_SANDBOX_CS, 'utf8');
    execFileSync(
      csc,
      ['/nologo', '/optimize+', '/target:exe', `/out:${exePath}`, csPath],
      {stdio: 'ignore', windowsHide: true, timeout: 30_000},
    );

    cachedHelperPath = existsSync(exePath) ? exePath : null;
  } catch {
    cachedHelperPath = null;
  }

  return cachedHelperPath ?? undefined;
}

export function windowsSandboxAvailable(): boolean {
  if (process.platform !== 'win32') return false;

  return Boolean(bundledHelperPath() || findCsc());
}

/** Dedicated Low-Integrity temp directory so read-only commands still have a writable TEMP/TMP. */
function ensureLowIntegrityTempDir(): string {
  if (cachedLowTempDir && existsSync(cachedLowTempDir)) {
    return cachedLowTempDir;
  }

  const dir = path.join(tmpdir(), 'werk-low-tmp');
  mkdirSync(dir, {recursive: true});

  try {
    execFileSync('icacls', [dir, '/setintegritylevel', '(OI)(CI)L'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5_000,
    });
  } catch {
    // Best-effort: if icacls fails, the dir still exists for standard temp usage.
  }

  cachedLowTempDir = dir;

  return dir;
}

/** Builds the argument list passed to `werk-win-sandbox.exe`. */
export function windowsSandboxArgs(
  command: string,
  cwd: string,
  readOnlyMounts: boolean,
): string[] {
  return [readOnlyMounts ? 'ro' : 'rw', cwd, command];
}

export function spawnWindowsSandbox(
  command: string,
  opts: WindowsSandboxOptions,
): ChildProcess {
  const helper = ensureWindowsSandboxHelper();

  if (!helper) {
    throw new Error(
      'Windows sandbox helper is unavailable (bundled binary and .NET csc.exe both missing).',
    );
  }

  const env: NodeJS.ProcessEnv = {...opts.env};

  if (opts.readOnlyMounts) {
    const lowTmp = ensureLowIntegrityTempDir();
    env.TEMP = lowTmp;
    env.TMP = lowTmp;
  }

  return spawn(
    helper,
    windowsSandboxArgs(command, opts.cwd, opts.readOnlyMounts),
    {
      cwd: opts.cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
}
