import { NOT_HANDLED } from "./route-result.mjs";
import crypto from "node:crypto";
import { fail, json, readJson, safeDecode } from "./http-helpers.mjs";
import { createFixedWindowRateLimiter } from "./rate-limit.mjs";
import {
  MODEL_CLASSIFIER_THRESHOLDS,
  answerLetter,
  buildChoiceRequest,
  buildDecisionRequest,
  decisionProbabilities,
  invalidClassifyRequest,
  letterProbabilities,
} from "../shared/model-classifier.mjs";

// Sorting a new item with a model (POST /api/lists/:id/classify). The browser sends the item and
// the list's categories as options (it has the document); the server adds the list's steering
// text, asks the model configured by CLASSIFIER_MODEL_* (a decision model by default, or a chat
// model) and answers with a probability per category. Answers are cached by request, so a repeated item costs nothing; failures
// answer 503 and the browser falls back to its local classifier.
// A handler answers the request and returns, or returns NOT_HANDLED so the next group can try.
export function createRoutesClassifier(ctx) {
  const { config, database, requireUser, trustedMutation, listRowById, accessFor } = ctx;
  const model = config.modelClassifier;
  // Each request may cost money: a person adds a few items a minute, not hundreds.
  const allowRequest = createFixedWindowRateLimiter({ limit: 60, windowMs: 60_000 });

  // Both kinds give answer keys (option letters or readable category paths) mapped to option ids.
  function buildRequest(options) {
    if (model?.kind === "chat") {
      const { letters, body } = buildChoiceRequest({ model: model.model, ...options });
      return { keys: letters, body };
    }
    return buildDecisionRequest({ model: model.model, ...options });
  }

  /** Probability per answer key; a chat answer without log probabilities may only be suggested. */
  function probabilitiesFrom(answer, keys) {
    if (model.kind !== "chat") return decisionProbabilities(answer, keys);
    const probabilities = letterProbabilities(answer, keys);
    if (probabilities) return probabilities;
    const letter = answerLetter(answer, keys);
    return letter ? new Map([[letter, MODEL_CLASSIFIER_THRESHOLDS.suggest]]) : null;
  }

  async function askModel(body) {
    const response = await fetch(model.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(model.apiKey ? { Authorization: `Bearer ${model.apiKey}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(model.timeoutMs),
    });
    if (!response.ok) throw new Error(`Model server answered ${response.status}`);
    return response.json();
  }

  return async function handle(request, response, url) {
    const match = url.pathname.match(/^\/api\/lists\/([^/]+)\/classify$/);
    if (!match || request.method !== "POST") return NOT_HANDLED;
    if (!trustedMutation(request, response)) return;
    const user = requireUser(request, response);
    if (!user) return;
    const row = listRowById(safeDecode(match[1]));
    if (!accessFor(row, user).write) return fail(response, row ? 403 : 404, row ? "List is read-only" : "List not found");
    if (!model) return fail(response, 503, "Sorting with a model is not configured on this server");
    if (!row.classifier_model) return fail(response, 409, "Sorting with a model is off for this list");
    const body = await readJson(request, 64_000);
    const invalid = invalidClassifyRequest(body);
    if (invalid) return fail(response, 400, invalid);
    const { keys, body: modelRequest } = buildRequest({
      item: body.item.trim(),
      options: body.options,
      instructions: row.classifier_instructions || "",
    });
    // The request names no ids, only descriptions: the cache holds answer keys, mapped per request.
    const key = crypto.createHash("sha256").update(JSON.stringify(modelRequest)).digest("hex");
    // Kept indefinitely: the key covers everything the answer depends on, so it never goes stale.
    // Unused entries pile up until a cleanup by last_used_at exists (TODO.md).
    const cached = database.prepare("SELECT probabilities FROM model_classifier_cache WHERE key = ?").get(key);
    if (cached) database.prepare("UPDATE model_classifier_cache SET last_used_at = ? WHERE key = ?").run(Date.now(), key);
    let byKey = cached ? JSON.parse(cached.probabilities) : null;
    if (!byKey) {
      // Only requests that reach the model count: a cached answer costs nothing.
      if (!allowRequest(user.id)) {
        response.setHeader("Retry-After", "60");
        return fail(response, 429, "Too many items to sort; slow down");
      }
      let answer;
      try {
        answer = await askModel(modelRequest);
      } catch (error) {
        console.warn(`Model classifier failed: ${error.message}`);
        return fail(response, 503, "The model could not be reached");
      }
      const probabilities = probabilitiesFrom(answer, keys);
      if (!probabilities) return fail(response, 503, "The model gave no usable answer");
      byKey = Object.fromEntries(probabilities);
      const now = Date.now();
      database.prepare("INSERT OR REPLACE INTO model_classifier_cache (key, probabilities, created_at, last_used_at) VALUES (?, ?, ?, ?)")
        .run(key, JSON.stringify(byKey), now, now);
    }
    const probabilities = Object.fromEntries(Object.entries(byKey)
      .filter(([answerKey]) => keys.has(answerKey))
      .map(([answerKey, value]) => [keys.get(answerKey), value])
      .sort((a, b) => b[1] - a[1]));
    json(response, 200, { probabilities, model: model.model, cached: !!cached });
  };
}
