import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const expectedWrangler = "4.171.0";
const auditPath = process.argv[2];
const lockPath = process.argv[3];
if (!auditPath || !lockPath) {
  throw new Error("Usage: node scripts/dependency-audit-gate.mjs <npm-audit.json> <wrangler-package-lock.json>");
}

const installedWrangler = JSON.parse(await readFile("node_modules/wrangler/package.json", "utf8"));
assert.equal(installedWrangler.version, expectedWrangler,
  `Unexpected installed Wrangler version: ${installedWrangler.version}; expected ${expectedWrangler}`);

const report = JSON.parse(await readFile(auditPath, "utf8"));
const counts = report.metadata?.vulnerabilities;
assert.ok(counts && typeof counts === "object", "npm audit JSON is missing metadata.vulnerabilities");
const high = Number(counts.high ?? 0);
const critical = Number(counts.critical ?? 0);
assert.ok(Number.isFinite(high) && Number.isFinite(critical), "npm audit severity counts are invalid");

const lock = JSON.parse(await readFile(lockPath, "utf8"));
assert.ok(Number(lock.lockfileVersion) >= 3, "Wrangler audit lockfile must be lockfileVersion 3 or newer");
const root = lock.packages?.[""];
assert.ok(root && typeof root === "object", "Wrangler audit lockfile is missing its root package entry");
const rootDependencies = {
  ...(root.dependencies || {}),
  ...(root.devDependencies || {}),
  ...(root.optionalDependencies || {}),
};
assert.equal(rootDependencies.wrangler, expectedWrangler,
  "Isolated audit lockfile must directly pin Wrangler 4.171.0");

const wsVersions = Object.entries(lock.packages || {})
  .filter(([packagePath, metadata]) =>
    packagePath === "node_modules/ws" ||
    packagePath.endsWith("/node_modules/ws") ||
    metadata?.name === "ws"
  )
  .map(([, metadata]) => String(metadata.version || ""));
assert.ok(wsVersions.length > 0, "Isolated Wrangler lockfile has no resolved ws package entries");

function isAtLeastFixed(version) {
  const match = version.match(/^([0-9]+)[.]([0-9]+)[.]([0-9]+)(?:[-+].*)?$/);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  if (major !== 8) return major > 8;
  if (minor !== 23) return minor > 23;
  return patch > 0 || (patch === 0 && version === "8.23.0");
}
const vulnerableWs = wsVersions.filter(version => !isAtLeastFixed(version));
const result = high === 0 && critical === 0 && vulnerableWs.length === 0 ? "PASS" : "FAIL";
console.log(JSON.stringify({
  installedWrangler: installedWrangler.version,
  auditedWrangler: rootDependencies.wrangler,
  npmAudit: { low: Number(counts.low ?? 0), moderate: Number(counts.moderate ?? 0), high, critical },
  wsVersions: [...new Set(wsVersions)].sort(),
  result
}, null, 2));
assert.deepEqual(vulnerableWs, [], "Found ws versions below the patched 8.23.0 floor: " + vulnerableWs.join(", "));
assert.equal(high, 0, "High severity npm advisories remain");
assert.equal(critical, 0, "Critical severity npm advisories remain");
