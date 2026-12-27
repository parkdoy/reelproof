// Checks that a ReelProof package has not changed since it was issued. Needs only Node.js.
// Usage: node verify-package.mjs package.zip public-key.pem
// Get the public key from the service itself (/v1/signing-key), never from the person who sent the ZIP.
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

function readZip(zip) {
  const end = zip.length - 22;
  if (end < 0 || zip.readUInt32LE(end) !== 0x06054b50) throw new Error("not a ReelProof ZIP, or data was added at the end");
  const count = zip.readUInt16LE(end + 10);
  const start = zip.readUInt32LE(end + 16);
  const files = new Map();
  let at = start;
  let expected = 0;
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(at) !== 0x02014b50 || zip.readUInt16LE(at + 10) !== 0) throw new Error("unreadable ZIP");
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString("latin1", at + 46, at + 46 + nameLength);
    const localName = zip.toString("latin1", local + 30, local + 30 + zip.readUInt16LE(local + 26));
    // Nothing may be hidden between files, and both name entries must agree.
    if (local !== expected || localName !== name || files.has(name)) throw new Error("unexpected data in the ZIP");
    const data = local + 30 + nameLength + zip.readUInt16LE(local + 28);
    files.set(name, zip.subarray(data, data + size));
    expected = data + size;
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  if (expected !== start || at !== end) throw new Error("unexpected data in the ZIP");
  return files;
}

/** Returns a list of problems. An empty list means the package is unchanged. */
export function verifyPackage(zip, publicKeyPem) {
  let files;
  try {
    files = readZip(zip);
  } catch (error) {
    return [error instanceof RangeError ? "unreadable ZIP" : error.message];
  }
  const manifestData = files.get("manifest.json");
  const signature = files.get("manifest.sig");
  if (!manifestData || !signature) return ["manifest.json or manifest.sig is missing"];
  const key = createPublicKey(publicKeyPem);
  if (key.asymmetricKeyType !== "ed25519") return ["the public key is not an Ed25519 key"];
  if (!verify(null, manifestData, key, Buffer.from(signature.toString("latin1").trim(), "base64"))) {
    return ["the signature does not match manifest.json"];
  }
  const problems = [];
  const listed = new Set(["manifest.json", "manifest.sig"]);
  for (const { path, sha256 } of JSON.parse(manifestData.toString("utf8")).files) {
    listed.add(path);
    const data = files.get(path);
    if (!data) problems.push(`${path} is missing`);
    else if (createHash("sha256").update(data).digest("hex") !== sha256) problems.push(`${path} has changed`);
  }
  for (const name of files.keys()) if (!listed.has(name)) problems.push(`${name} was added`);
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [zipPath, keyPath] = process.argv.slice(2);
  if (!zipPath || !keyPath) {
    console.error("Usage: node verify-package.mjs package.zip public-key.pem");
    process.exit(2);
  }
  const problems = verifyPackage(readFileSync(zipPath), readFileSync(keyPath, "utf8"));
  if (problems.length === 0) {
    console.log("OK: nothing has changed since this package was issued.");
    console.log("This does not show that the evidence inside is genuine.");
  } else {
    console.error(`FAILED:\n- ${problems.join("\n- ")}`);
    process.exit(1);
  }
}
