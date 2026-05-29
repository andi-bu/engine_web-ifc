import fs from "fs";
import path from "path";
import { performance } from "perf_hooks";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "../..");
const defaultModelDir = path.join(repoRoot, "tests/ifcfiles/private");

const args = process.argv.slice(2);
const modelDir = path.resolve(args[0] ?? defaultModelDir);
const batchSize = Number.parseInt(args[1] ?? "10000", 10);
const rounds = Number.parseInt(args[2] ?? "7", 10);

function usage() {
  console.log(
    [
      "Usage: node --expose-gc tests/bulk-lines-diagnostics/benchmark-bulk-lines.mjs [modelDir] [batchSize] [rounds]",
      "",
      `Default modelDir: ${defaultModelDir}`,
      "Times full-model traversal with GetLines, bulk transport, reconstruction, and GetBulkLines for every .ifc file in the directory.",
    ].join("\n")
  );
}

if (args.includes("--help") || args.includes("-h")) {
  usage();
  process.exit(0);
}

if (!fs.existsSync(modelDir) || !fs.statSync(modelDir).isDirectory()) {
  console.error(`Model directory not found: ${modelDir}`);
  process.exit(1);
}

if (!Number.isFinite(batchSize) || batchSize <= 0) {
  console.error(`Invalid batch size: ${args[1]}`);
  process.exit(1);
}

if (!Number.isFinite(rounds) || rounds <= 0) {
  console.error(`Invalid rounds: ${args[2]}`);
  process.exit(1);
}

const webIfcPath = path.join(repoRoot, "dist/web-ifc-api-node.js");
if (!fs.existsSync(webIfcPath)) {
  console.error(
    `Built API not found: ${webIfcPath}\nRun npm run build-api after building wasm first.`
  );
  process.exit(1);
}

const modelPaths = fs
  .readdirSync(modelDir)
  .filter((fileName) => fileName.toLowerCase().endsWith(".ifc"))
  .sort()
  .map((fileName) => path.join(modelDir, fileName));

if (modelPaths.length === 0) {
  console.error(`No .ifc files found in ${modelDir}`);
  process.exit(1);
}

const WebIFCModule = await import(pathToFileUrl(webIfcPath));
const WebIFC = WebIFCModule.default ?? WebIFCModule;

const ifcApi = new WebIFC.IfcAPI();
await ifcApi.Init();
ifcApi.SetLogLevel(WebIFC.LogLevel.LOG_LEVEL_OFF);

for (const methodName of [
  "GetBulkLines",
  "GetBulkLinesData",
  "GetLinesFromBulkLinesData",
]) {
  if (typeof ifcApi[methodName] !== "function") {
    console.error(`IfcAPI.${methodName} is not available in the built dist API.`);
    process.exit(1);
  }
}

console.log(`Model directory: ${modelDir}`);
console.log(`Files: ${modelPaths.length}`);
console.log(`Batch size: ${batchSize}`);
console.log(`Measured rounds: ${rounds}`);
console.log("");
console.log(
  [
    "file",
    "lines",
    "GetLines median ms",
    "Bulk fetch median ms",
    "Reconstruct median ms",
    "GetBulkLines median ms",
    "speedup",
    "Bulk fetch mean ms",
    "Reconstruct mean ms",
  ].join("\t")
);

let totalLines = 0;
let totalGetLinesMedian = 0;
let totalBulkMedian = 0;
let totalTransformMedian = 0;
let totalGetBulkLinesMedian = 0;

for (const modelPath of modelPaths) {
  const modelData = fs.readFileSync(modelPath);
  const modelID = ifcApi.OpenModel(modelData);
  const ids = Array.from(ifcApi.GetAllLines(modelID));
  const batches = makeBatches(ids, batchSize);

  totalLines += ids.length;

  runFullTraversal(ifcApi.GetLines.bind(ifcApi), modelID, batches);
  runBulkFetch(ifcApi, modelID, batches);
  const bulkBatches = fetchBulkBatches(ifcApi, modelID, batches);
  runBulkTransform(ifcApi, modelID, bulkBatches);
  runFullTraversal(ifcApi.GetBulkLines.bind(ifcApi), modelID, batches);
  collectGarbage();

  const getLinesTimes = [];
  const bulkTimes = [];
  const transformTimes = [];
  const getBulkLinesTimes = [];

  for (let round = 0; round < rounds; round++) {
    if (round % 2 === 0) {
      getLinesTimes.push(timeTraversal(ifcApi.GetLines.bind(ifcApi), modelID, batches));
      bulkTimes.push(timeBulkFetch(ifcApi, modelID, batches));
      transformTimes.push(timeBulkTransform(ifcApi, modelID, bulkBatches));
      getBulkLinesTimes.push(
        timeTraversal(ifcApi.GetBulkLines.bind(ifcApi), modelID, batches)
      );
    } else {
      getBulkLinesTimes.push(
        timeTraversal(ifcApi.GetBulkLines.bind(ifcApi), modelID, batches)
      );
      transformTimes.push(timeBulkTransform(ifcApi, modelID, bulkBatches));
      bulkTimes.push(timeBulkFetch(ifcApi, modelID, batches));
      getLinesTimes.push(timeTraversal(ifcApi.GetLines.bind(ifcApi), modelID, batches));
    }
    collectGarbage();
  }

  const getLinesMedian = median(getLinesTimes);
  const bulkMedian = median(bulkTimes);
  const transformMedian = median(transformTimes);
  const getBulkLinesMedian = median(getBulkLinesTimes);
  const bulkMean = mean(bulkTimes);
  const transformMean = mean(transformTimes);

  totalGetLinesMedian += getLinesMedian;
  totalBulkMedian += bulkMedian;
  totalTransformMedian += transformMedian;
  totalGetBulkLinesMedian += getBulkLinesMedian;

  console.log(
    [
      path.basename(modelPath),
      ids.length,
      formatMs(getLinesMedian),
      formatMs(bulkMedian),
      formatMs(transformMedian),
      formatMs(getBulkLinesMedian),
      `${(getLinesMedian / getBulkLinesMedian).toFixed(2)}x`,
      formatMs(bulkMean),
      formatMs(transformMean),
    ].join("\t")
  );

  if (typeof ifcApi.CloseModel === "function") ifcApi.CloseModel(modelID);
  collectGarbage();
}

console.log("");
console.log(
  [
    "TOTAL median sum",
    totalLines,
    formatMs(totalGetLinesMedian),
    formatMs(totalBulkMedian),
    formatMs(totalTransformMedian),
    formatMs(totalGetBulkLinesMedian),
    `${(totalGetLinesMedian / totalGetBulkLinesMedian).toFixed(2)}x`,
    "",
    "",
  ].join("\t")
);

function makeBatches(ids, size) {
  const batches = [];
  for (let offset = 0; offset < ids.length; offset += size) {
    batches.push(ids.slice(offset, offset + size));
  }
  return batches;
}

function timeTraversal(method, modelID, batches) {
  const start = performance.now();
  runFullTraversal(method, modelID, batches);
  return performance.now() - start;
}

function runFullTraversal(method, modelID, batches) {
  let count = 0;
  for (const batch of batches) {
    count += method(modelID, batch).length;
  }
  return count;
}

function timeBulkFetch(api, modelID, batches) {
  const start = performance.now();
  runBulkFetch(api, modelID, batches);
  return performance.now() - start;
}

function runBulkFetch(api, modelID, batches) {
  let count = 0;
  for (const batch of batches) {
    const bulkLineData = api.GetBulkLinesData(modelID, batch);
    count += bulkLineData.lineData.length / 4;
  }
  return count;
}

function fetchBulkBatches(api, modelID, batches) {
  return batches.map((batch) => api.GetBulkLinesData(modelID, batch));
}

function timeBulkTransform(api, modelID, bulkBatches) {
  const start = performance.now();
  runBulkTransform(api, modelID, bulkBatches);
  return performance.now() - start;
}

function runBulkTransform(api, modelID, bulkBatches) {
  let count = 0;
  for (const bulkLineData of bulkBatches) {
    count += api.GetLinesFromBulkLinesData(modelID, bulkLineData).length;
  }
  return count;
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle];
  return (sorted[middle - 1] + sorted[middle]) / 2;
}

function mean(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function formatMs(value) {
  return value.toFixed(2);
}

function collectGarbage() {
  if (typeof global.gc === "function") global.gc();
}

function pathToFileUrl(filePath) {
  const resolved = path.resolve(filePath).replace(/\\/g, "/");
  return `file://${resolved.startsWith("/") ? "" : "/"}${resolved}`;
}
