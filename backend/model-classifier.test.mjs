import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, test } from "node:test";
import {
  buildChoiceRequest,
  buildDecisionRequest,
  decisionProbabilities,
  invalidClassifyRequest,
  letterProbabilities,
} from "../shared/model-classifier.mjs";
import { openDatabase } from "./database.mjs";
import { addSession, addUser, freePort, startTestServer } from "./test-support.mjs";

// A stand-in for OpenRouter. Decisions requests get a choice answer with a probability per
// category that favours `state.decision`; chat completions get log probabilities that favour
// the letter `state.letter`. It records what it was asked.
function startModelServer() {
  const calls = [];
  const state = { decision: "EDEKA / Obst", letter: "B", status: 200, probabilities: true, logprobs: true };
  const server = http.createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    calls.push({ url: request.url, headers: request.headers, body });
    if (state.status !== 200) {
      response.writeHead(state.status).end();
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    if (request.url.endsWith("/chat/completions")) {
      const top = [{ token: state.letter, logprob: Math.log(0.9) }, { token: "A", logprob: Math.log(0.1) }]
        .filter((entry, index, all) => all.findIndex((other) => other.token === entry.token) === index);
      response.end(JSON.stringify({
        choices: [{
          message: { content: state.letter },
          logprobs: state.logprobs ? { content: [{ token: state.letter, logprob: Math.log(0.9), top_logprobs: top }] } : null,
        }],
      }));
      return;
    }
    const keys = Object.keys(body.questions.category.criteria);
    const probabilities = Object.fromEntries(keys.map((key) => [key, key === state.decision ? 0.9 : 0.1 / (keys.length - 1)]));
    response.end(JSON.stringify({
      answers: { category: { type: "choice", choice: state.decision, confidence: 0.9, ...(state.probabilities ? { probabilities } : {}) } },
      usage: { cost: 0.00005 },
    }));
  });
  return { server, calls, state };
}

const options = [
  { id: "kuehl", name: "Kühlregal", parent: "ALDI", keywords: ["Milch"], examples: ["schinken"] },
  { id: "obst", name: "Obst", parent: "EDEKA" },
  { id: "drogerie", name: "Drogerie" },
];

describe("the classify request", () => {
  test("a decision request asks one choice question with a readable criterion per category", () => {
    const { keys, body } = buildDecisionRequest({ model: "m", item: "Gouda", options, instructions: " Käse kommt ins Kühlregal. " });
    assert.deepEqual([...keys], [["ALDI / Kühlregal", "kuehl"], ["EDEKA / Obst", "obst"], ["Drogerie", "drogerie"]]);
    assert.equal(body.model, "m");
    assert.deepEqual(body.state, { item: "Gouda" });
    const question = body.questions.category;
    assert.equal(question.type, "choice");
    assert.match(question.instructions, /shopping list[\s\S]*\n\nHow this household sorts:\nKäse kommt ins Kühlregal\.$/);
    assert.deepEqual(question.criteria, {
      "ALDI / Kühlregal": 'Section "Kühlregal"; in "ALDI"; typical items: Milch; sorted here before: schinken',
      "EDEKA / Obst": 'Section "Obst"; in "EDEKA"',
      Drogerie: 'Section "Drogerie"',
    });
    const twins = buildDecisionRequest({ model: "m", item: "x", options: [{ id: "a", name: "Obst" }, { id: "b", name: "Obst" }] });
    assert.deepEqual([...twins.keys.keys()], ["Obst", "Obst (2)"]);
  });

  test("decision probabilities keep known categories, fall back to the winner's confidence, and refuse nothing else", () => {
    const keys = new Map([["A", "a"], ["B", "b"]]);
    const result = decisionProbabilities({ answers: { category: { choice: "A", probabilities: { A: 0.6, B: 0.2, Z: 0.2 } } } }, keys);
    assert.ok(Math.abs(result.get("A") - 0.75) < 1e-9);
    assert.deepEqual([...decisionProbabilities({ answers: { category: { choice: "B", confidence: 0.7 } } }, keys)], [["B", 0.7]]);
    assert.equal(decisionProbabilities({ answers: { category: { type: "refusal" } } }, keys), null);
    assert.equal(decisionProbabilities({ answers: { category: { choice: "Z", confidence: 0.9 } } }, keys), null);
    assert.equal(decisionProbabilities({}, keys), null);
  });

  test("a chat request puts the options first, the item last and the household's rules into the system prompt", () => {
    const { letters, body } = buildChoiceRequest({ model: "m", item: "Gouda", options, instructions: " Käse kommt ins Kühlregal. " });
    assert.deepEqual([...letters], [["A", "kuehl"], ["B", "obst"], ["C", "drogerie"]]);
    assert.match(body.messages[0].content, /How this household sorts:\nKäse kommt ins Kühlregal\.\n\nAnswer with the letter/);
    assert.equal(body.messages[1].content, [
      "Options:",
      'A) Section "Kühlregal"; in "ALDI"; typical items: Milch; sorted here before: schinken',
      'B) Section "Obst"; in "EDEKA"',
      'C) Section "Drogerie"',
      "",
      "Item: Gouda",
    ].join("\n"));
    assert.equal(body.max_tokens, 1);
    assert.equal(body.logprobs, true);
  });

  test("letter probabilities ignore tokens that are not options", () => {
    const letters = new Map([["A", "x"], ["B", "y"]]);
    const result = letterProbabilities({ choices: [{ logprobs: { content: [{ token: "A", logprob: 0, top_logprobs: [
      { token: "A", logprob: Math.log(0.6) }, { token: "B)", logprob: Math.log(0.2) }, { token: "Z", logprob: Math.log(0.2) },
    ] }] } }] }, letters);
    assert.ok(Math.abs(result.get("A") - 0.75) < 1e-9);
    assert.equal(letterProbabilities({ choices: [{ message: { content: "A" } }] }, letters), null);
  });

  test("requests from the browser are checked before anything is sent", () => {
    assert.equal(invalidClassifyRequest({ item: "Milch", options }), null);
    assert.match(invalidClassifyRequest({ item: "", options }), /Item/);
    assert.match(invalidClassifyRequest({ item: "Milch", options: options.slice(0, 1) }), /options/);
    assert.match(invalidClassifyRequest({ item: "Milch", options: [...options, options[0]] }), /id/);
    assert.match(invalidClassifyRequest({ item: "Milch", options: [{ id: "a", name: "A" }, { id: "b", name: "B", examples: "x" }] }), /examples/);
    assert.match(invalidClassifyRequest({ item: "x".repeat(201), options }), /Item/);
  });
});

async function startWithModel(model, env) {
  const modelPort = await freePort();
  await new Promise((resolve) => model.server.listen(modelPort, "127.0.0.1", resolve));
  const server = await startTestServer({
    env: { CLASSIFIER_MODEL_API_KEY: "test-key", CLASSIFIER_MODEL: "test/model", ...env(modelPort) },
    seed(database) {
      for (const id of ["owner", "bob"]) {
        addUser(database, id);
        addSession(database, id, `${id}-session`);
      }
    },
  });
  const created = await server.api("owner-session", "POST", "/api/lists", { name: "Einkauf", slug: "einkauf" });
  return { server, listId: created.json.list.id, created };
}

describe("POST /api/lists/:id/classify with a decision model (the default)", () => {
  let model;
  let server;
  let listId;

  before(async () => {
    model = startModelServer();
    let created;
    ({ server, listId, created } = await startWithModel(model, (port) => ({ CLASSIFIER_MODEL_BASE_URL: `http://127.0.0.1:${port}/api/alpha/decisions` })));
    assert.equal(created.json.list.classifierModel, false);
    assert.equal(created.json.list.classifierModelAvailable, true);
  });

  after(async () => {
    await server?.stop();
    await new Promise((resolve) => model?.server.close(resolve));
  });

  test("is refused while the list has it off, and the owner turns it on with steering text", async () => {
    assert.equal((await server.api("owner-session", "POST", `/api/lists/${listId}/classify`, { item: "Milch", options })).status, 409);
    assert.equal((await server.api("owner-session", "PATCH", `/api/lists/${listId}`, { classifierModel: "yes" })).status, 400);
    assert.equal((await server.api("owner-session", "PATCH", `/api/lists/${listId}`, { classifierInstructions: "x".repeat(2001) })).status, 400);
    const updated = await server.api("owner-session", "PATCH", `/api/lists/${listId}`, {
      classifierModel: true, classifierInstructions: "  Käse kommt ins Kühlregal.  ",
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.json.list.classifierModel, true);
    assert.equal(updated.json.list.classifierInstructions, "Käse kommt ins Kühlregal.");
    assert.equal(model.calls.length, 0);
  });

  test("answers with a probability per category and caches the model's answer", async () => {
    const first = await server.api("owner-session", "POST", `/api/lists/${listId}/classify`, { item: "Äpfel", options });
    assert.equal(first.status, 200);
    assert.deepEqual(Object.keys(first.json.probabilities), ["obst", "kuehl", "drogerie"]);
    assert.ok(Math.abs(first.json.probabilities.obst - 0.9) < 1e-9);
    assert.equal(first.json.model, "test/model");
    assert.equal(first.json.cached, false);
    assert.equal(model.calls.length, 1);
    const [call] = model.calls;
    assert.equal(call.url, "/api/alpha/decisions");
    assert.equal(call.headers.authorization, "Bearer test-key");
    assert.equal(call.body.model, "test/model");
    assert.deepEqual(call.body.state, { item: "Äpfel" });
    assert.match(call.body.questions.category.instructions, /Käse kommt ins Kühlregal\.$/);

    const again = await server.api("owner-session", "POST", `/api/lists/${listId}/classify`, { item: "Äpfel", options });
    assert.equal(again.json.cached, true);
    assert.deepEqual(again.json.probabilities, first.json.probabilities);
    assert.equal(model.calls.length, 1);
  });

  test("cached answers are kept however old, and each use is recorded", async () => {
    const database = openDatabase(server.directory);
    try {
      const longAgo = Date.now() - 60 * 86_400_000;
      database.prepare("UPDATE model_classifier_cache SET created_at = ?, last_used_at = ?").run(longAgo, longAgo);
      const before = model.calls.length;
      const result = await server.api("owner-session", "POST", `/api/lists/${listId}/classify`, { item: "Äpfel", options });
      assert.equal(result.json.cached, true);
      assert.equal(model.calls.length, before);
      const row = database.prepare("SELECT created_at, last_used_at FROM model_classifier_cache").get();
      assert.equal(row.created_at, longAgo);
      assert.ok(row.last_used_at > Date.now() - 60_000);
    } finally {
      database.close();
    }
  });

  test("an answer with only the winner's confidence still counts", async () => {
    model.state.probabilities = false;
    model.state.decision = "Drogerie";
    const result = await server.api("owner-session", "POST", `/api/lists/${listId}/classify`, { item: "Zahnpasta", options });
    model.state.probabilities = true;
    model.state.decision = "EDEKA / Obst";
    assert.deepEqual(result.json.probabilities, { drogerie: 0.9 });
  });

  test("a failing model or an answer naming no category answers 503 so the browser falls back to its own classifier", async () => {
    model.state.status = 500;
    const failed = await server.api("owner-session", "POST", `/api/lists/${listId}/classify`, { item: "Brot", options });
    model.state.status = 200;
    assert.equal(failed.status, 503);
    model.state.probabilities = false;
    model.state.decision = "Elsewhere";
    const unknown = await server.api("owner-session", "POST", `/api/lists/${listId}/classify`, { item: "Kerzen", options });
    model.state.probabilities = true;
    model.state.decision = "EDEKA / Obst";
    assert.equal(unknown.status, 503);
  });

  test("needs a signed-in person who may write to the list, and valid options", async () => {
    assert.equal((await server.api(undefined, "POST", `/api/lists/${listId}/classify`, { item: "Milch", options })).status, 401);
    assert.equal((await server.api("bob-session", "POST", `/api/lists/${listId}/classify`, { item: "Milch", options })).status, 403);
    assert.equal((await server.api("owner-session", "POST", `/api/lists/${listId}/classify`, { item: "Milch", options: [] })).status, 400);
    assert.equal((await server.api("owner-session", "POST", `/api/lists/${listId}/classify`, { item: "Milch", options },
      { Origin: "https://elsewhere.example" })).status, 403);
  });
});

describe("POST /api/lists/:id/classify with a chat model (CLASSIFIER_MODEL_KIND=chat)", () => {
  let model;
  let server;
  let listId;

  before(async () => {
    model = startModelServer();
    ({ server, listId } = await startWithModel(model, (port) => ({
      CLASSIFIER_MODEL_KIND: "chat", CLASSIFIER_MODEL_BASE_URL: `http://127.0.0.1:${port}/v1`,
    })));
    assert.equal((await server.api("owner-session", "PATCH", `/api/lists/${listId}`, { classifierModel: true })).status, 200);
  });

  after(async () => {
    await server?.stop();
    await new Promise((resolve) => model?.server.close(resolve));
  });

  test("asks the chat completions API and reads the letter probabilities", async () => {
    const result = await server.api("owner-session", "POST", `/api/lists/${listId}/classify`, { item: "Äpfel", options });
    assert.equal(result.status, 200);
    assert.deepEqual(Object.keys(result.json.probabilities), ["obst", "kuehl"]);
    assert.ok(Math.abs(result.json.probabilities.obst - 0.9) < 1e-9);
    assert.equal(model.calls[0].url, "/v1/chat/completions");
    assert.match(model.calls[0].body.messages[1].content, /\n\nItem: Äpfel$/);
  });

  test("an answer without log probabilities is only good enough for a suggestion", async () => {
    model.state.logprobs = false;
    model.state.letter = "C";
    const result = await server.api("owner-session", "POST", `/api/lists/${listId}/classify`, { item: "Zahnpasta", options });
    model.state.logprobs = true;
    model.state.letter = "B";
    assert.deepEqual(result.json.probabilities, { drogerie: 0.5 });
  });
});

test("a server without CLASSIFIER_MODEL_* says the model is unavailable", async () => {
  const server = await startTestServer({
    env: { CLASSIFIER_MODEL_BASE_URL: "", CLASSIFIER_MODEL_API_KEY: "", OPENROUTER_API_KEY: "" },
    seed(database) {
      addUser(database, "owner");
      addSession(database, "owner", "owner-session");
    },
  });
  try {
    const created = await server.api("owner-session", "POST", "/api/lists", { name: "L", slug: "l", classifierModel: true });
    assert.equal(created.json.list.classifierModelAvailable, false);
    assert.equal((await server.api("owner-session", "POST", `/api/lists/${created.json.list.id}/classify`, { item: "Milch", options })).status, 503);
  } finally {
    await server.stop();
  }
});
