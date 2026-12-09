import path from "node:path";

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function url(value, name) {
  try {
    return new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute URL`);
  }
}

export function loadConfig() {
  const appOrigin = url(process.env.APP_ORIGIN || "http://localhost:3000", "APP_ORIGIN");
  const publicUrl = url(process.env.PUBLIC_URL || "http://localhost:3030", "PUBLIC_URL");
  const authLoginLimit = Number(process.env.AUTH_LOGIN_LIMIT || 30);
  const scimToken = process.env.SCIM_TOKEN || null;
  if (!Number.isInteger(authLoginLimit) || authLoginLimit < 1) {
    throw new Error("AUTH_LOGIN_LIMIT must be a positive integer");
  }
  if (scimToken && Buffer.byteLength(scimToken) < 32) {
    throw new Error("SCIM_TOKEN must be at least 32 bytes");
  }

  // Sorting new items with a model (OpenRouter by default). Off unless an API key or a base URL
  // (e.g. a local llama.cpp server) is configured; lists opt in too.
  const modelBaseUrl = process.env.CLASSIFIER_MODEL_BASE_URL || "";
  const modelApiKey = process.env.CLASSIFIER_MODEL_API_KEY || process.env.OPENROUTER_API_KEY || "";
  // "decision": a decision model through a Decisions API (default: TypeSafe Jev on OpenRouter);
  // "chat": a chat model through an OpenAI-compatible API, with log probabilities.
  const modelKind = process.env.CLASSIFIER_MODEL_KIND || "decision";
  if (!["decision", "chat"].includes(modelKind)) throw new Error("CLASSIFIER_MODEL_KIND must be decision or chat");
  const modelDefaults = modelKind === "chat"
    ? { baseUrl: "https://openrouter.ai/api/v1", model: "openai/gpt-4o-mini" }
    : { baseUrl: "https://openrouter.ai/api/alpha/decisions", model: "typesafe/jev-1.14" };
  const modelBase = modelBaseUrl ? url(modelBaseUrl, "CLASSIFIER_MODEL_BASE_URL").href.replace(/\/$/, "") : modelDefaults.baseUrl;
  const modelClassifier = modelBaseUrl || modelApiKey
    ? {
      kind: modelKind,
      // The URL requests go to: the decisions endpoint itself, or the chat API's completions.
      endpoint: modelKind === "chat" ? `${modelBase}/chat/completions` : modelBase,
      apiKey: modelApiKey || null,
      model: process.env.CLASSIFIER_MODEL || modelDefaults.model,
      timeoutMs: Number(process.env.CLASSIFIER_MODEL_TIMEOUT_MS || 8000),
    }
    : null;

  return {
    host: process.env.HOST || "127.0.0.1",
    port: Number(process.env.PORT || 3030),
    appOrigin,
    publicUrl,
    dataDir: path.resolve(process.env.DATA_DIR || "./data"),
    staticDir: path.resolve(process.env.STATIC_DIR || "./out"),
    oidc: {
      issuer: url(required("OIDC_ISSUER"), "OIDC_ISSUER"),
      clientId: required("OIDC_CLIENT_ID"),
      clientSecret: process.env.OIDC_CLIENT_SECRET || undefined,
      scope: process.env.OIDC_SCOPE || "openid email profile",
    },
    sessionDays: Number(process.env.SESSION_DAYS || 30),
    trustProxy: process.env.TRUST_PROXY === "true",
    authLoginLimit,
    scimToken,
    modelClassifier,
    secureCookies: process.env.SECURE_COOKIES
      ? process.env.SECURE_COOKIES === "true"
      : publicUrl.protocol === "https:",
  };
}
