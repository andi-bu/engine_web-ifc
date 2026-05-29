import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "../..");

const defaultModelPath = path.join(
  repoRoot,
  "tests/ifcfiles/private/IFC4_Testfile_concepts.ifc"
);

const args = process.argv.slice(2);
const modelPath = path.resolve(args[0] ?? defaultModelPath);
const batchSize = Number.parseInt(args[1] ?? "1000", 10);
const maxMismatches = Number.parseInt(args[2] ?? "20", 10);

function usage() {
  console.log(
    [
      "Usage: node tests/bulk-lines-diagnostics/compare-bulk-lines.mjs [modelPath] [batchSize] [maxMismatches]",
      "",
      `Default model: ${defaultModelPath}`,
      "Compares GetLines(modelID, ids) with GetBulkLines(modelID, ids) for every line in the model.",
    ].join("\n")
  );
}

if (args.includes("--help") || args.includes("-h")) {
  usage();
  process.exit(0);
}

if (!fs.existsSync(modelPath)) {
  console.error(`Model file not found: ${modelPath}`);
  process.exit(1);
}

if (!Number.isFinite(batchSize) || batchSize <= 0) {
  console.error(`Invalid batch size: ${args[1]}`);
  process.exit(1);
}

const webIfcPath = path.join(repoRoot, "dist/web-ifc-api-node.js");
if (!fs.existsSync(webIfcPath)) {
  console.error(
    `Built API not found: ${webIfcPath}\nRun npm run build-release or npm run build-debug first.`
  );
  process.exit(1);
}

const WebIFCModule = await import(pathToFileUrl(webIfcPath));
const WebIFC = WebIFCModule.default ?? WebIFCModule;

const ifcApi = new WebIFC.IfcAPI();
await ifcApi.Init();
ifcApi.SetLogLevel(WebIFC.LogLevel.LOG_LEVEL_OFF);

if (typeof ifcApi.GetBulkLines !== "function") {
  console.error("IfcAPI.GetBulkLines is not available in the built dist API.");
  process.exit(1);
}

const modelData = fs.readFileSync(modelPath);
const modelID = ifcApi.OpenModel(modelData);
const ids = [];
const allLines = ifcApi.GetAllLines(modelID);
for (const expressID of allLines) ids.push(expressID);

console.log(`Model: ${modelPath}`);
console.log(`Lines: ${ids.length}`);
console.log(`Batch size: ${batchSize}`);

let mismatchCount = 0;
let comparedCount = 0;

for (let offset = 0; offset < ids.length; offset += batchSize) {
  const batchIds = ids.slice(offset, offset + batchSize);
  const expected = ifcApi.GetLines(modelID, batchIds);
  const actual = ifcApi.GetBulkLines(modelID, batchIds);

  const lengthDiff = compareValues(expected.length, actual.length);
  if (lengthDiff) {
    logMismatch("batch.length", batchIds, lengthDiff, expected.length, actual.length);
    mismatchCount++;
  }

  const resultCount = Math.min(expected.length, actual.length);
  for (let i = 0; i < resultCount; i++) {
    comparedCount++;
    const expectedNorm = normalize(expected[i]);
    const actualNorm = normalize(actual[i]);
    const diff = compareValues(expectedNorm, actualNorm);
    if (diff) {
      const expressID = expected[i]?.expressID ?? actual[i]?.expressID ?? batchIds[i];
      logMismatch(`#${expressID}${diff.path}`, batchIds, diff, expectedNorm, actualNorm);
      mismatchCount++;
      if (mismatchCount >= maxMismatches) {
        finish(1);
      }
    }
  }
}

finish(mismatchCount === 0 ? 0 : 1);

function finish(exitCode) {
  if (typeof ifcApi.CloseModel === "function") ifcApi.CloseModel(modelID);

  if (exitCode === 0) {
    console.log(`No mismatches found. Compared ${comparedCount} lines.`);
  } else {
    console.error(
      `Found ${mismatchCount} mismatch(es). Compared ${comparedCount} line result(s).`
    );
  }
  process.exit(exitCode);
}

function normalize(value, seen = new WeakSet()) {
  if (value === undefined) return { __type: "undefined" };
  if (typeof value === "number" && Number.isNaN(value)) return { __type: "NaN" };
  if (value === null || typeof value !== "object") return value;

  if (seen.has(value)) return { __type: "circular" };
  seen.add(value);

  if (Array.isArray(value)) {
    const normalized = value.map((item) => normalize(item, seen));
    seen.delete(value);
    return normalized;
  }

  if (ArrayBuffer.isView(value)) {
    seen.delete(value);
    return {
      __type: value.constructor.name,
      values: Array.from(value),
    };
  }

  const normalized = {};
  const constructorName = value.constructor?.name;
  if (constructorName && constructorName !== "Object") {
    normalized.__ctor = constructorName;
  }

  for (const key of Object.keys(value).sort()) {
    normalized[key] = normalize(value[key], seen);
  }

  seen.delete(value);
  return normalized;
}

function compareValues(expected, actual, currentPath = "") {
  if (Object.is(expected, actual)) return null;

  if (typeof expected !== typeof actual) {
    return {
      path: currentPath,
      reason: `type differs: ${typeof expected} !== ${typeof actual}`,
    };
  }

  if (expected === null || actual === null || typeof expected !== "object") {
    return {
      path: currentPath,
      reason: "value differs",
    };
  }

  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual)) {
      return { path: currentPath, reason: "array/object shape differs" };
    }
    if (expected.length !== actual.length) {
      return {
        path: `${currentPath}.length`,
        reason: `${expected.length} !== ${actual.length}`,
      };
    }
    for (let i = 0; i < expected.length; i++) {
      const diff = compareValues(expected[i], actual[i], `${currentPath}[${i}]`);
      if (diff) return diff;
    }
    return null;
  }

  const expectedKeys = Object.keys(expected).sort();
  const actualKeys = Object.keys(actual).sort();
  if (expectedKeys.length !== actualKeys.length) {
    return {
      path: currentPath,
      reason: `key count differs: ${expectedKeys.length} !== ${actualKeys.length}`,
    };
  }

  for (let i = 0; i < expectedKeys.length; i++) {
    if (expectedKeys[i] !== actualKeys[i]) {
      return {
        path: currentPath,
        reason: `key differs: ${expectedKeys[i]} !== ${actualKeys[i]}`,
      };
    }
  }

  for (const key of expectedKeys) {
    const diff = compareValues(
      expected[key],
      actual[key],
      currentPath ? `${currentPath}.${key}` : `.${key}`
    );
    if (diff) return diff;
  }

  return null;
}

function logMismatch(label, batchIds, diff, expected, actual) {
  console.error("\nMismatch:", label);
  console.error("Reason:", diff.reason);
  console.error("Batch:", `${batchIds[0]}..${batchIds[batchIds.length - 1]}`);
  console.error("GetLines:", truncate(JSON.stringify(expected, null, 2)));
  console.error("GetBulkLines:", truncate(JSON.stringify(actual, null, 2)));
}

function truncate(value, maxLength = 4000) {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength)}\n... truncated ...`;
}

function pathToFileUrl(filePath) {
  const resolved = path.resolve(filePath).replace(/\\/g, "/");
  return `file://${resolved.startsWith("/") ? "" : "/"}${resolved}`;
}
