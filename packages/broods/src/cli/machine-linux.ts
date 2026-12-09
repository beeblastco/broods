// The Linux side of `broods machine setup`: a TPM key, a systemd user service and a bwrap lock.

import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { MachineKey } from "../machine-key.ts";

const BWRAP = "/usr/bin/bwrap";
const TPM_DEVICE = "/dev/tpmrm0";
const TPM_TCTI = `device:${TPM_DEVICE}`;
// The same template every time, so the TPM derives the same parent key from its seed.
const TPM_PARENT = ["-C", "o", "-G", "ecc256"];

export const SYSTEMD_UNIT = "broods-machine.service";

/** A key the TPM made: `public` and `private` as tpm2-tools wrote them, in base64. */
interface TpmKeyFile {
  public: string;
  private: string;
}

/**
 * The command an agent's bash runs as: everything visible except Broods' own files, the
 * folders that change what the service runs, and the user's systemd, which runs as you unlocked.
 */
export function bwrapShell(
  code: string,
  home: string,
  runtimeDir: string | undefined,
): string[] {
  // Made first: a folder that does not exist yet would let an agent create it unlocked.
  const readOnly = [
    join(configHome(home), "systemd"),
    join(configHome(home), "environment.d"),
    join(process.env.XDG_DATA_HOME || join(home, ".local", "share"), "systemd"),
  ];
  for (const path of readOnly)
    mkdirSync(path, { recursive: true, mode: 0o700 });
  const bus = runtimeDir ? join(runtimeDir, "bus") : undefined;
  const manager = runtimeDir ? join(runtimeDir, "systemd") : undefined;

  return [
    BWRAP,
    "--dev-bind",
    "/",
    "/",
    "--tmpfs",
    join(home, ".broods"),
    ...readOnly.flatMap((path): string[] => ["--ro-bind", path, path]),
    ...(bus && existsSync(bus) ? ["--ro-bind", "/dev/null", bus] : []),
    ...(manager && existsSync(manager) ? ["--tmpfs", manager] : []),
    "--unsetenv",
    "DBUS_SESSION_BUS_ADDRESS",
    "--die-with-parent",
    "/bin/bash",
    "-lc",
    code,
  ];
}

/** Why the bwrap lock cannot run here, or nothing when it can. */
export function bwrapProblem(): string | undefined {
  if (!existsSync(BWRAP)) {
    return "bubblewrap is not installed. Install it (Ubuntu: `sudo apt install bubblewrap`)";
  }
  const run = spawnSync(BWRAP, ["--dev-bind", "/", "/", "/bin/true"], {
    encoding: "utf8",
  });
  if (run.status === 0) return undefined;

  return [
    `bubblewrap cannot start here (${run.stderr.trim()}).`,
    "On Ubuntu 24.04 AppArmor blocks it until bwrap has a profile:",
    `  printf 'abi <abi/4.0>,\\ninclude <tunables/global>\\nprofile bwrap ${BWRAP} flags=(unconfined) {\\n  userns,\\n}\\n' | sudo tee /etc/apparmor.d/bwrap`,
    "  sudo apparmor_parser -r /etc/apparmor.d/bwrap",
  ].join("\n");
}

/** The systemd user unit. systemd restarts it after anything but a clean exit. */
export function systemdUnit(options: {
  execStart: string[];
  logFile: string;
  path: string;
}): string {
  // Every setting expands %; only ExecStart also expands $.
  const quoted = (value: string): string =>
    `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
  const log = options.logFile.replace(/%/g, "%%");

  return [
    "[Unit]",
    "Description=Broods machine service",
    "",
    "[Service]",
    `ExecStart=${options.execStart.map((arg): string => quoted(arg).replace(/\$/g, "$$$$")).join(" ")}`,
    "Restart=on-failure",
    "RestartSec=10",
    `Environment=${quoted(`PATH=${options.path}`)}`,
    `StandardOutput=append:${log}`,
    `StandardError=append:${log}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/** The ASN.1 ECDSA signature tpm2-tools writes, as the 64 raw bytes the gateway checks. */
export function derSignatureToRaw(der: Uint8Array): Uint8Array {
  const raw = new Uint8Array(64);
  // SEQUENCE { INTEGER r, INTEGER s }; each integer may carry a leading zero.
  let offset = 2;
  for (const half of [0, 1]) {
    if (der[0] !== 0x30 || der[offset] !== 0x02) {
      throw new Error("tpm2_sign wrote a signature that is not DER ECDSA.");
    }
    const length = der[offset + 1] ?? 0;
    const value = der.subarray(offset + 2, offset + 2 + length);
    const trimmed = value.subarray(Math.max(0, value.length - 32));
    raw.set(trimmed, half * 32 + 32 - trimmed.length);
    offset += 2 + length;
  }

  return raw;
}

/** Makes a key in the TPM, saves its wrapped halves to `keyFile`, returns its public key. */
export function tpmCreateKey(keyFile: string): string {
  return withTpm(keyFile, (dir, tpm): string => {
    tpm("tpm2_createprimary", ["-Q", ...TPM_PARENT, "-c", "p.ctx"]);
    tpm("tpm2_create", [
      "-Q",
      "-C",
      "p.ctx",
      "-G",
      "ecc256:ecdsa-sha256",
      "-u",
      "k.pub",
      "-r",
      "k.priv",
    ]);
    const key: TpmKeyFile = {
      public: readFileSync(join(dir, "k.pub")).toString("base64"),
      private: readFileSync(join(dir, "k.priv")).toString("base64"),
    };
    writeFileSync(keyFile, JSON.stringify(key), { mode: 0o600 });

    return tpmPublicKey(keyFile);
  });
}

/** The key `tpmCreateKey` made, for the service to sign with. */
export function tpmKey(keyFile: string, publicKey: string): MachineKey {
  return {
    publicKey: publicKey,
    sign: (message: string): Promise<Uint8Array> =>
      Promise.resolve(
        withTpm(keyFile, (dir, tpm): Uint8Array => {
          load(dir, tpm, keyFile);
          writeFileSync(join(dir, "m"), message);
          tpm("tpm2_sign", [
            "-Q",
            "-c",
            "k.ctx",
            "-g",
            "sha256",
            "-s",
            "ecdsa",
            "-f",
            "plain",
            "-o",
            "s.sig",
            "m",
          ]);

          return derSignatureToRaw(readFileSync(join(dir, "s.sig")));
        }),
      ),
  };
}

/** Why this computer cannot keep a key in its TPM, or nothing when it can. */
export function tpmProblem(): string | undefined {
  if (!existsSync(TPM_DEVICE)) {
    return "This computer has no TPM 2.0 chip, so its key cannot be kept in hardware. Pass --software-key to keep it in a file instead.";
  }
  if (spawnSync("tpm2_sign", ["--version"]).status !== 0) {
    return "tpm2-tools is not installed. Install it (Ubuntu: `sudo apt install tpm2-tools`), or pass --software-key.";
  }
  try {
    accessSync(TPM_DEVICE, constants.R_OK | constants.W_OK);
  } catch {
    return `Your user cannot use ${TPM_DEVICE}. Run \`sudo usermod -aG tss $USER\`, then reboot so the service gets the group too, and run setup again.`;
  }

  return undefined;
}

/** The public key, SPKI in base64, of the key `tpmCreateKey` made. */
export function tpmPublicKey(keyFile: string): string {
  return withTpm(keyFile, (dir, tpm): string => {
    load(dir, tpm, keyFile);
    tpm("tpm2_readpublic", ["-Q", "-c", "k.ctx", "-f", "der", "-o", "k.der"]);

    return readFileSync(join(dir, "k.der")).toString("base64");
  });
}

/** The folder systemd reads this user's units from. */
export function unitFolder(home = homedir()): string {
  return join(configHome(home), "systemd", "user");
}

function configHome(home: string): string {
  return process.env.XDG_CONFIG_HOME || join(home, ".config");
}

function load(
  dir: string,
  tpm: (command: string, args: string[]) => void,
  keyFile: string,
): void {
  const key: TpmKeyFile = JSON.parse(readFileSync(keyFile, "utf8"));
  writeFileSync(join(dir, "k.pub"), Buffer.from(key.public, "base64"));
  writeFileSync(join(dir, "k.priv"), Buffer.from(key.private, "base64"));
  tpm("tpm2_createprimary", ["-Q", ...TPM_PARENT, "-c", "p.ctx"]);
  tpm("tpm2_load", [
    "-Q",
    "-C",
    "p.ctx",
    "-u",
    "k.pub",
    "-r",
    "k.priv",
    "-c",
    "k.ctx",
  ]);
}

// Runs tpm2-tools in a private folder next to the key, removed afterwards.
function withTpm<T>(
  keyFile: string,
  work: (dir: string, tpm: (command: string, args: string[]) => void) => T,
): T {
  const parent = join(keyFile, "..");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(parent, "tpm-"));
  const tpm = (command: string, args: string[]): void => {
    const run = spawnSync(command, ["-T", TPM_TCTI, ...args], {
      cwd: dir,
      encoding: "utf8",
    });
    if (run.status !== 0) {
      throw new Error(
        `${command} failed: ${(run.stderr || run.error?.message || "").trim()}`,
      );
    }
  };
  try {
    return work(dir, tpm);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
