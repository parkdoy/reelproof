import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface Signer {
  keyId: string;
  publicKeyPem: string;
  sign(data: Buffer): Buffer;
}

function load(path: string): KeyObject {
  try {
    return createPrivateKey(readFileSync(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const { privateKey } = generateKeyPairSync("ed25519");
  // "wx" refuses to replace a key that appeared in the meantime.
  writeFileSync(path, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
  return privateKey;
}

/** The private key is created once in the data folder, which is never part of the repository. */
export function openSigner(dataDir: string): Signer {
  const privateKey = load(join(dataDir, "signing-key.pem"));
  if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("signing-key.pem is not an Ed25519 key");
  const publicKey = createPublicKey(privateKey);
  return {
    keyId: createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex"),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    sign: (data) => sign(null, data, privateKey),
  };
}
