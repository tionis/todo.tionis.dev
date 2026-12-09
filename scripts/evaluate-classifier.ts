// Replays a list export and scores classifiers against what people actually did
// (lib/classifier-eval.ts). Usage:
//
//   npm run eval:classifier -- <export.json> [--methods current,lookup-first,naive-bayes,jev,jev-fallback]
//                              [--max-requests 300] [--max-events N] [--json]
//                              [--trusted] [--since YYYY-MM-DD] [--review sheet.csv] [--verdicts sheet.csv]
//                              [--instructions steering.txt]
//
// --trusted scores only labels a person chose (manual moves, check-offs of items they placed);
// --since scores only events from that day on. --review writes the events where a method
// disagrees with the label (or the label is untrusted) for a person to judge, and --verdicts
// scores against a filled-in sheet (lib/classifier-eval-review.ts).
//
// `jev` and `jev-fallback` ask a decision model through OpenRouter's Decisions API with
// OPENROUTER_API_KEY and send item texts and category names to it. JEV_MODEL picks the model
// (default typesafe/jev-1.14; also e.g. liquid/d1.2, cloudflare/clef-flash), JEV_BASE_URL another
// endpoint with JEV_API_KEY (AIMLAPI, or a local Laya server's /v1/systemone). --instructions
// applies to them too. Responses are cached in .cache/jev/.
//
// `llm`, `embed` and their `-fallback` variants use OpenAI-compatible APIs (lib/classifier-eval-models.ts):
// OpenRouter with OPENROUTER_API_KEY by default, or a local server via LLM_BASE_URL / EMBED_BASE_URL
// (e.g. http://localhost:11434/v1 for Ollama), models LLM_MODEL / EMBED_MODEL. They send item texts
// and category names to that server. Variables are also read from .env.eval if it exists.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  currentMethod,
  formatPercent,
  formatTable,
  jevFallbackMethod,
  jevMethod,
  lookupFirst,
  naiveBayesMethod,
  parseExport,
  replay,
  thresholdSweep,
  DEFAULT_JEV_THRESHOLDS,
  DEFAULT_NB_THRESHOLDS,
  type EvalMethod,
  type JevRequest,
  type JevResponse,
} from "../lib/classifier-eval";
import { buildReviewSheet, parseVerdicts } from "../lib/classifier-eval-review";
import { labelEvents } from "../lib/classifier-eval";
import {
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_EMBEDDING_THRESHOLDS,
  DEFAULT_LLM_MODEL,
  DEFAULT_LLM_THRESHOLDS,
  diskJsonCache,
  embeddingMethod,
  llmChoiceMethod,
  type ModelStats,
} from "../lib/classifier-eval-models";

const OPENROUTER = "https://openrouter.ai/api/v1";

function parseArgs(argv: string[]) {
  const args = {
    file: "", methods: ["current", "lookup-first", "naive-bayes"], maxRequests: 300, maxEvents: 0, json: false,
    trusted: false, since: "", review: "", verdicts: "", instructions: "",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => argv[++index] ?? "";
    if (arg === "--methods") args.methods = value().split(",").map((name) => name.trim()).filter(Boolean);
    else if (arg === "--max-requests") args.maxRequests = Number(value());
    else if (arg === "--max-events") args.maxEvents = Number(value());
    else if (arg === "--json") args.json = true;
    else if (arg === "--trusted") args.trusted = true;
    else if (arg === "--since") args.since = value();
    else if (arg === "--review") args.review = value();
    else if (arg === "--verdicts") args.verdicts = value();
    else if (arg === "--instructions") args.instructions = value();
    else if (arg.startsWith("--")) throw new Error(`Unknown option ${arg}`);
    else args.file = arg;
  }
  if (!args.file) throw new Error("Usage: evaluate-classifier <export.json> [--methods …] [--max-requests N] [--max-events N] [--json]");
  return args;
}

function diskCache(directory: string) {
  const file = (request: JevRequest) => path.join(directory, `${createHash("sha256").update(JSON.stringify(request)).digest("hex")}.json`);
  return {
    async get(request: JevRequest) {
      try {
        return JSON.parse(await readFile(file(request), "utf8")) as JevResponse;
      } catch {
        return undefined;
      }
    },
    async set(request: JevRequest, response: JevResponse) {
      await mkdir(directory, { recursive: true });
      await writeFile(file(request), JSON.stringify(response));
    },
  };
}

async function main() {
  try {
    process.loadEnvFile(".env.eval");
  } catch {
    // No .env.eval: the environment alone.
  }
  const args = parseArgs(process.argv.slice(2));
  const data = parseExport(JSON.parse(await readFile(args.file, "utf8")));
  const wantsJev = args.methods.some((name) => name === "jev" || name === "jev-fallback");
  const apiKey = process.env.JEV_API_KEY || (process.env.JEV_BASE_URL ? process.env.AIMLAPI_KEY : process.env.OPENROUTER_API_KEY);
  if (wantsJev && !apiKey) {
    console.error("No key for the decision model (OPENROUTER_API_KEY, or JEV_API_KEY with JEV_BASE_URL): leaving out jev and jev-fallback.");
    args.methods = args.methods.filter((name) => name !== "jev" && name !== "jev-fallback");
  }
  // Steering text for the models, like a list owner's notes on how the household sorts.
  const instructions = args.instructions ? await readFile(args.instructions, "utf8") : undefined;
  const jev = apiKey && wantsJev
    ? jevMethod({
      apiKey,
      baseUrl: process.env.JEV_BASE_URL || undefined,
      model: process.env.JEV_MODEL || undefined,
      cache: diskCache(path.resolve(".cache/jev")),
      maxRequests: args.maxRequests,
      instructions,
    })
    : undefined;
  const env = process.env;
  const modelOptions = (kind: "llm" | "embed") => {
    const baseUrl = (kind === "llm" ? env.LLM_BASE_URL : env.EMBED_BASE_URL) || OPENROUTER;
    const apiKey = (kind === "llm" ? env.LLM_API_KEY : env.EMBED_API_KEY) || (baseUrl === OPENROUTER ? env.OPENROUTER_API_KEY : undefined);
    const model = (kind === "llm" ? env.LLM_MODEL : env.EMBED_MODEL) || (kind === "llm" ? DEFAULT_LLM_MODEL : DEFAULT_EMBEDDING_MODEL);
    return { baseUrl, apiKey, model, maxRequests: args.maxRequests, cache: diskJsonCache(path.resolve(`.cache/${kind}`)) };
  };
  for (const kind of ["llm", "embed"] as const) {
    const wanted = args.methods.some((name) => name === kind || name === `${kind}-fallback`);
    const { baseUrl, apiKey } = modelOptions(kind);
    if (wanted && baseUrl === OPENROUTER && !apiKey) {
      console.error(`OPENROUTER_API_KEY is not set: leaving out ${kind} and ${kind}-fallback.`);
      args.methods = args.methods.filter((name) => name !== kind && name !== `${kind}-fallback`);
    }
  }
  const models: Record<string, (EvalMethod & { stats: ModelStats }) | undefined> = {
    llm: args.methods.some((name) => name.startsWith("llm")) ? llmChoiceMethod({ ...modelOptions("llm"), instructions }) : undefined,
    embed: args.methods.some((name) => name.startsWith("embed")) ? embeddingMethod(modelOptions("embed")) : undefined,
  };
  const available: Record<string, () => EvalMethod> = {
    current: () => currentMethod,
    "lookup-first": () => lookupFirst(currentMethod),
    "naive-bayes": () => naiveBayesMethod(),
    jev: () => jev!,
    "jev-fallback": () => jevFallbackMethod(jev!),
    llm: () => models.llm!,
    "llm-fallback": () => jevFallbackMethod(models.llm!, "llm-fallback"),
    embed: () => models.embed!,
    "embed-fallback": () => jevFallbackMethod(models.embed!, "embed-fallback"),
  };
  const methods = args.methods.map((name) => {
    if (!available[name]) throw new Error(`Unknown method ${name} (known: ${Object.keys(available).join(", ")})`);
    return available[name]();
  });

  const since = args.since ? Date.parse(args.since) : undefined;
  if (args.since && Number.isNaN(since)) throw new Error(`--since ${args.since} is not a date`);
  const verdicts = args.verdicts
    ? parseVerdicts(await readFile(args.verdicts, "utf8"), data.categories, labelEvents(data))
    : undefined;
  const reports = await replay(data, methods, {
    maxEvents: args.maxEvents || undefined,
    trustedOnly: args.trusted,
    since,
    verdicts,
    onProgress: (done, total) => {
      if (process.stderr.isTTY && (done % 25 === 0 || done === total)) process.stderr.write(`\r${done}/${total} events`);
    },
  });
  if (process.stderr.isTTY) process.stderr.write("\n");
  if (args.review) {
    await writeFile(args.review, buildReviewSheet(reports, data.categories));
    console.error(`Review sheet written to ${args.review}.`);
  }

  const sweeps = Object.fromEntries(reports
    .filter((report) => ["naive-bayes", "jev", "llm", "embed"].includes(report.method))
    .map((report) => [report.method, thresholdSweep(report.results)]));

  if (args.json) {
    console.log(JSON.stringify({
      list: data.list.name,
      reports: reports.map(({ method, outcome, confusion }) => ({ method, outcome, confusion })),
      sweeps,
      jev: jev?.stats,
      llm: models.llm?.stats,
      embed: models.embed?.stats,
    }, null, 2));
    return;
  }

  console.log(`List: ${data.list.name ?? "?"}, ${data.categories.length} categories, ${data.classifierHistory.length} samples, ${data.todos.length} todos`);
  const scope = [
    args.trusted ? "only labels a person chose" : "all labels",
    since ? `events since ${args.since}` : "all events",
    verdicts ? `${verdicts.size} reviewed verdicts` : "no review",
  ];
  console.log(`Scored: ${scope.join(", ")}\n`);
  console.log(formatTable(reports));
  console.log("\nauto = sorted without asking; sugg = offered as a suggestion; top-1 = predicted category right at any confidence");
  console.log("(abstaining counts as wrong); cold = the item text had never been placed before.");
  console.log(`Thresholds: naive-bayes auto ≥ ${DEFAULT_NB_THRESHOLDS.auto}, suggest ≥ ${DEFAULT_NB_THRESHOLDS.suggest}; jev auto ≥ ${DEFAULT_JEV_THRESHOLDS.auto}, suggest ≥ ${DEFAULT_JEV_THRESHOLDS.suggest}; llm auto ≥ ${DEFAULT_LLM_THRESHOLDS.auto}, suggest ≥ ${DEFAULT_LLM_THRESHOLDS.suggest}; embed auto ≥ ${DEFAULT_EMBEDDING_THRESHOLDS.auto}, suggest ≥ ${DEFAULT_EMBEDDING_THRESHOLDS.suggest} (chosen up front).`);

  for (const [method, sweep] of Object.entries(sweeps)) {
    console.log(`\nThreshold sweep for ${method} (same predictions; picking the best row tunes on this data, so it is an upper bound):`);
    for (const { thresholds, outcome } of sweep) {
      const autoTotal = outcome.autoCorrect + outcome.autoWrong;
      console.log(`  auto ≥ ${thresholds.auto.toFixed(2)}: auto ${autoTotal} (wrong ${outcome.autoWrong}, precision ${formatPercent(autoTotal ? outcome.autoCorrect / autoTotal : null)}), suggested ${outcome.suggestCorrect + outcome.suggestWrong}, abstained ${outcome.abstained}`);
    }
  }

  for (const report of reports) {
    if (report.confusion.length === 0) continue;
    console.log(`\nWrong auto-sorts by ${report.method} (expected → predicted):`);
    for (const { expected, predicted, count } of report.confusion) console.log(`  ${count}× ${expected} → ${predicted}`);
  }

  if (jev) {
    const { requests, cached, skipped, failed, usdSpent } = jev.stats;
    console.log(`\nDecision model (${process.env.JEV_MODEL || "typesafe/jev-1.14"}): ${requests} requests, ${cached} from cache, ${skipped} skipped (--max-requests), ${failed} failed, $${usdSpent.toFixed(5)} spent.`);
    if (skipped || failed) console.log(`Warning: Jev abstained on ${skipped + failed} events it never saw, so its numbers are incomplete; raise --max-requests or limit --max-events.`);
  }
  printStats(`LLM (${modelOptions("llm").model})`, models.llm?.stats);
  printStats(`Embeddings (${modelOptions("embed").model})`, models.embed?.stats);
}

function printStats(label: string, stats: ModelStats | undefined) {
  if (!stats) return;
  const { requests, cached, skipped, failed, usdSpent, withoutLogprobs } = stats;
  console.log(`\n${label}: ${requests} requests, ${cached} from cache, ${skipped} skipped (--max-requests), ${failed} failed, $${usdSpent.toFixed(5)} spent${withoutLogprobs ? `, ${withoutLogprobs} answers without log probabilities (suggestions only)` : ""}.`);
  if (skipped || failed) console.log(`Warning: ${label} abstained on ${skipped + failed} requests it never made, so its numbers are incomplete; raise --max-requests or limit --max-events.`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
