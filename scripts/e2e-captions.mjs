// Runs inside the Sprite with real speech recognition and translation. Costs a fraction of a cent per video.
// Usage: node scripts/e2e-captions.mjs <video.mp4>...
import { readFileSync } from "node:fs";

const base = "http://127.0.0.1:8080";
for (const file of process.argv.slice(2)) {
  const made = await (await fetch(`${base}/v1/projects`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "SAMPLE captions e2e", commercial: true, platforms: [], region: "other" }),
  })).json();
  const call = (method, path, body) => fetch(`${base}/v1/projects/${made.id}${path}`, { method, headers: { authorization: `Bearer ${made.token}`, ...(body && { "content-type": "application/octet-stream" }) }, body });
  try {
    console.log(`\n${file}: upload ${(await call("PUT", "/video", readFileSync(file))).status}`);
    const started = Date.now();
    console.log(`start ${(await call("POST", "/captions")).status}`);
    let captions;
    do {
      await new Promise((resolve) => setTimeout(resolve, 300));
      ({ captions } = await (await call("GET", "")).json());
    } while (captions.state === "working" && Date.now() - started < 60_000);
    console.log(`${captions.state} ${captions.error ?? ""} after ${((Date.now() - started) / 1000).toFixed(1)} s`);
    if (captions.state === "ready") for (const name of ["ko.srt", "en.vtt", "ja.srt"]) console.log(`--- ${name}\n${await (await call("GET", `/captions/${name}`)).text()}`);
  } finally {
    console.log(`deleted ${(await call("DELETE", "")).status}`);
  }
}
