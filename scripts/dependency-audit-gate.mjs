import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

const expectedWrangler = "4.171.0";
const auditPath = process.argv[2];
if (!auditPath) throw new Error("Usage: node scripts/dependency-audit-gate.mjs <npm-audit.json>");

const wrangler = JSON.parse(await readFile("node_modules/wrangler/package.json", "utf8"));
assert.equal(wrangler.version, expectedWrangler,
  `Unexpected Wrangler version: ${wrangler.version}; expected ${expectedWrangler}`);

const report = JSON.parse(await readFile(auditPath, "utf8"));
const counts = report.metadata?.vulnerabilities;
assert.ok(counts && typeof counts === "object", "npm audit JSON is missing metadata.vulnerabilities");
const high = Number(counts.high ?? 0);
const critical = Number(counts.critical ?? 0);
assert.ok(Number.isFinite(high) && Number.isFinite(critical), "npm audit severity counts are invalid");

const wsVersions = [];
async function scanPackageDirectory(packageDir) {
  let manifest;
  try {
    manifest = JSON.parse(await readFile(path.join(packageDir, "package.json"), "utf8"));
  } catch {
    return;
  }
  if (manifest.name === "ws") wsVersions.push(String(manifest.version || ""));
  const nested = path.join(packageDir, "node_modules");
  try {
    await readdir(nested);
    await scanNodeModules(nested);
  } catch {
    // Packages without nested node_modules are normal.
  }
}
async function scanNodeModules(nodeModulesDir) {
  let entries;
  try {
    entries = await readdir(nodeModulesDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const entryPath = path.join(nodeModulesDir, entry.name);
    if (entry.name.startsWith("@")) {
      let scoped;
      try { scoped = await readdir(entryPath, { withFileTypes: true }); } catch { continue; }
      for (const child of scoped) {
        if (child.isDirectory()) await scanPackageDirectory(path.join(entryPath, child.name));
      }
    } else {
      await scanPackageDirectory(entryPath);
    }
  }
}
await scanNodeModules(path.resolve("node_modules"));
assert.ok(wsVersions.length > 0, "Could not locate any installed ws package in Wrangler's dependency tree");
function atLeastFixed(version) {
  const match = version.match(/^([0-9]+)[.]([0-9]+)[.]([0-9]+)/);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 8 || (major === 8 && (minor > 23 || (minor === 23 && patch >= 0)));
}
const vulnerableWs = wsVersions.filter(version => !atLeastFixed(version));
console.log(JSON.stringify({
  wrangler: wrangler.version,
  npmAudit: { low: Number(counts.low ?? 0), moderate: Number(counts.moderate ?? 0), high, critical },
  wsVersions: [...new Set(wsVersions)].sort(),
  result: high === 0 && critical === 0 && vulnerableWs.length === 0 ? "PASS" : "FAIL"
}, null, 2));
assert.deepEqual(vulnerableWs, [], "Found ws versions below the patched 8.23.0 floor: " + vulnerableWs.join(", "));
assert.equal(high, 0, "High severity npm advisories remain");
assert.equal(critical, 0, "Critical severity npm advisories remain");
