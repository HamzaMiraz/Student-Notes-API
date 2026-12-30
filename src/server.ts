import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { createApp } from "./app.ts";
import { connectToServer, openEmbedded } from "./db.ts";
import { createAiExtractor, geminiCaller } from "./extract/ai.ts";
import { extractWithRules } from "./extract/rules.ts";
import type { Extractor } from "./extract/schema.ts";

const port = Number(process.env.PORT || 3000);
const databaseUrl = process.env.DATABASE_URL;
const apiKey = process.env.GEMINI_API_KEY;

const extract: Extractor = apiKey
  ? createAiExtractor(geminiCaller(apiKey, process.env.GEMINI_MODEL || "gemini-3.5-flash-lite"))
  : async (note) => extractWithRules(note);

function stop(message: string): never {
  console.error(message);
  process.exit(1);
}

// Take the port before opening the database. The embedded database must only be open in one process,
// so a second "npm start" has to stop here.
let app: RequestListener = (_req, res) => res.writeHead(503).end();
const server = createServer((req, res) => app(req, res)).listen(port);
try {
  await once(server, "listening");
} catch (err) {
  const inUse = (err as { code?: string }).code === "EADDRINUSE";
  stop(
    inUse
      ? `Port ${port} is already in use. Stop the server that is already running, or set another PORT in .env.`
      : `Could not start on port ${port}: ${(err as Error).message}`,
  );
}

try {
  app = createApp(await (databaseUrl ? connectToServer(databaseUrl) : openEmbedded("data/postgres")), extract);
} catch (err) {
  stop(`Could not open the database: ${(err as Error).message || (err as { code?: string }).code}`);
}
console.log(
  `Listening on http://localhost:${port} (database: ${databaseUrl ? "PostgreSQL server" : "embedded PostgreSQL"}, extractor: ${apiKey ? "Gemini" : "rules"})`,
);
