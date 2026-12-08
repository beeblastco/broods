// A computer's own key. It signs the short-lived proof that opens the machine socket.

const PROOF_PREFIX = "bmac_";
const ALGORITHM = { name: "ECDSA", namedCurve: "P-256" };

export interface MachineKey {
  /** P-256 public key, SPKI in base64: what `registerMachine` takes. */
  publicKey: string;
  /** The raw 64-byte ECDSA signature over the SHA-256 of the message. */
  sign: (message: string) => Promise<Uint8Array>;
}

/**
 * Makes a key, or loads the one `privateKey` holds (PKCS#8 in base64). Keep `privateKey` in a
 * file only its user can read. A key kept in hardware implements `MachineKey` itself instead.
 */
export async function createMachineKey(
  privateKey?: string,
): Promise<MachineKey & { privateKey: string }> {
  const pair = privateKey
    ? undefined
    : await crypto.subtle.generateKey(ALGORITHM, true, ["sign"]);
  const signing =
    pair?.privateKey ??
    (await crypto.subtle.importKey(
      "pkcs8",
      Buffer.from(privateKey ?? "", "base64"),
      ALGORITHM,
      true,
      ["sign"],
    ));
  const { d: _secret, ...jwk } = await crypto.subtle.exportKey("jwk", signing);
  const verifying = await crypto.subtle.importKey(
    "jwk",
    { ...jwk, key_ops: ["verify"] },
    ALGORITHM,
    true,
    ["verify"],
  );
  const base64 = async (
    format: "pkcs8" | "spki",
    key: CryptoKey,
  ): Promise<string> =>
    Buffer.from(await crypto.subtle.exportKey(format, key)).toString("base64");

  return {
    privateKey: await base64("pkcs8", signing),
    publicKey: await base64("spki", verifying),
    sign: async (message: string): Promise<Uint8Array> =>
      new Uint8Array(
        await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          signing,
          new TextEncoder().encode(message),
        ),
      ),
  };
}

/** A fresh proof for one connection. It is good for a minute and for one use. */
export async function machineProof(key: MachineKey): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(key.publicKey),
  );
  const keyHash = Buffer.from(digest).toString("hex");
  const signed = `${PROOF_PREFIX}${keyHash}.${Date.now()}.${crypto.randomUUID()}`;
  const signature = await key.sign(signed);

  return `${signed}.${Buffer.from(signature).toString("base64url")}`;
}
