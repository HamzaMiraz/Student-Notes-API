import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, test, type TestContext } from "node:test";
import { createApp } from "../src/app.ts";
import { connectToServer, openEmbedded } from "../src/db.ts";
import { createAiExtractor } from "../src/extract/ai.ts";
import { extractWithRules } from "../src/extract/rules.ts";
import type { Extractor } from "../src/extract/schema.ts";

// In-memory PostgreSQL by default. Set TEST_DATABASE_URL to run against a real server instead.
const url = process.env.TEST_DATABASE_URL;
const db = await (url ? connectToServer(url) : openEmbedded());
after(() => db.close());

/** Starts the real app on a free port, with a new student for every test. */
async function startApi(t: TestContext, extract: Extractor = async (note) => extractWithRules(note)) {
  const server = createApp(db, extract).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const base = `http://localhost:${(server.address() as AddressInfo).port}/students/${crypto.randomUUID()}`;
  const read = async (response: Response) => ({ status: response.status, body: (await response.json()) as any });
  const postRaw = async (body: string) =>
    read(await fetch(`${base}/updates`, { method: "POST", headers: { "Content-Type": "application/json" }, body }));

  return {
    postRaw,
    post: (note: unknown) => postRaw(JSON.stringify({ note })),
    profile: async () => read(await fetch(`${base}/profile`)),
  };
}

const names = (items: { name: string }[]) => items.map((item) => item.name);

test("a normal note updates the profile and the change log points back to it", async (t) => {
  const api = await startApi(t);
  const note = "I dropped biology club, built a Discord bot in TypeScript, and now want a remote backend internship.";

  const created = await api.post(note);
  assert.equal(created.status, 201);

  const { status, body } = await api.profile();
  assert.equal(status, 200);
  assert.deepEqual(names(body.profile.skills), ["TypeScript"]);
  assert.deepEqual(names(body.profile.experiences), ["Discord bot"]);
  assert.deepEqual(names(body.profile.goals), ["remote backend internship"]);
  assert.deepEqual(names(body.past), ["biology club"]);
  assert.equal(body.recentChanges.length, 4);
  for (const change of body.recentChanges) {
    assert.deepEqual(change.note, { id: created.body.noteId, text: note });
  }
});

test("repeated notes and different spellings do not create duplicates", async (t) => {
  const api = await startApi(t);
  await api.post("I built a Discord bot in TypeScript");

  const resent = await api.post("  i built a discord bot in typescript! ");
  assert.equal(resent.status, 200);
  assert.equal(resent.body.duplicate, true);

  const reworded = await api.post("Made the discord-bot using TS");
  assert.equal(reworded.status, 201);
  assert.deepEqual(reworded.body.changes, []);

  assert.deepEqual((await api.post("I know typescript")).body.changes, []);
  assert.deepEqual((await api.post("I used TYPESCRIPT")).body.changes, []);

  const { body } = await api.profile();
  assert.deepEqual(names(body.profile.skills), ["TypeScript"]);
  assert.deepEqual(names(body.profile.experiences), ["Discord bot"]);
});

test("an older note sent again is a duplicate unless it changes the profile", async (t) => {
  const api = await startApi(t);
  const first = await api.post("I learned Docker");
  await api.post("I changed my mind, I want to become a data scientist");
  await api.post("I want to win a hackathon");
  const before = (await api.profile()).body;

  const resent = await api.post("I learned Docker");
  assert.equal(resent.status, 200);
  assert.deepEqual(resent.body, { noteId: first.body.noteId, duplicate: true, changes: [] });

  // Must not retire the newer hackathon goal.
  assert.equal((await api.post("I changed my mind, I want to become a data scientist")).body.duplicate, true);
  assert.deepEqual((await api.profile()).body, before);

  await api.post("I stopped using Docker");
  const relearned = await api.post("I learned Docker");
  assert.equal(relearned.status, 201);
  assert.deepEqual(relearned.body.changes, [{ action: "restored", category: "skill", name: "Docker" }]);
});

test("changing your mind about a club does not touch your goals", async (t) => {
  const api = await startApi(t);
  await api.post("I want a backend internship");
  await api.post("I changed my mind about chess club, and I want to learn guitar");

  const { body } = await api.profile();
  assert.deepEqual(names(body.profile.goals), ["backend internship", "learn guitar"]);
  assert.deepEqual(names(body.past), ["chess club"]);
});

test("items always come back in the order skills, interests, experiences, goals", async (t) => {
  const api = await startApi(t);
  await api.post("I want a backend internship. I joined the chess club. I love robotics. I learned Python");
  assert.deepEqual(Object.keys((await api.profile()).body.profile), ["skills", "interests", "experiences", "goals"]);

  await api.post("I no longer want a backend internship. I quit the chess club. I lost interest in robotics. I stopped using Python");
  const { body } = await api.profile();
  assert.deepEqual(body.past.map((item: any) => item.category), ["skill", "interest", "experience", "goal"]);
});

test("changing a goal retires only the latest one and keeps it in the history", async (t) => {
  const api = await startApi(t);
  await api.post("I want to win a hackathon");
  await api.post("I want a backend internship");
  await api.post("I want a remote backend internship");
  await api.post("I changed my mind, I want to become a data scientist");

  const { body } = await api.profile();
  assert.deepEqual(names(body.profile.goals), ["win a hackathon", "data scientist"]);
  assert.deepEqual(names(body.past), ["remote backend internship"]);
  assert.deepEqual(
    body.recentChanges.map((change: any) => [change.action, change.name]),
    [
      ["replaced", "remote backend internship"],
      ["added", "data scientist"],
      ["updated", "remote backend internship"],
      ["added", "backend internship"],
      ["added", "win a hackathon"],
    ],
  );
});

test("bad input gets a clear 4xx error, saves nothing and never reaches the AI", async (t) => {
  let extractorCalls = 0;
  const api = await startApi(t, async (note) => {
    extractorCalls++;
    return extractWithRules(note);
  });
  const cases: [string, number, string][] = [
    ['{"note": "   "}', 400, "INVALID_NOTE"],
    ['{"note": "?!..."}', 400, "INVALID_NOTE"],
    ['{"note": 42}', 400, "INVALID_NOTE"],
    ["{}", 400, "INVALID_NOTE"],
    ["[]", 400, "INVALID_NOTE"],
    ['{"note": "broken', 400, "INVALID_JSON"],
    [JSON.stringify({ note: "" }), 400, "INVALID_NOTE"],
    [JSON.stringify({ note: "a".repeat(501) }), 400, "INVALID_NOTE"],
    [JSON.stringify({ note: "a".repeat(50_000) }), 413, "BODY_TOO_LARGE"],
  ];
  for (const [body, status, code] of cases) {
    const response = await api.postRaw(body);
    assert.equal(response.status, status, body.slice(0, 40));
    assert.equal(response.body.error.code, code, body.slice(0, 40));
  }
  assert.equal(extractorCalls, 0);
  assert.equal((await api.profile()).status, 404);

  assert.equal((await api.post("a".repeat(500))).status, 201);
  assert.equal(extractorCalls, 1);
});

test("a broken AI reply returns 502 and saves nothing, and a retry works", async (t) => {
  const replies = [
    "Sure! Here is the JSON you asked for:",
    '{"items": [{"category": "hobby", "name": "chess", "action": "add"}]}',
    "null",
    '```json\n{"items": [{"category": "skill", "name": "ts", "action": "add"}]}\n```',
  ];
  const api = await startApi(t, createAiExtractor(async () => replies.shift()!));

  for (let i = 0; i < 3; i++) {
    const response = await api.post("I learned TypeScript");
    assert.equal(response.status, 502);
    assert.equal(response.body.error.code, "EXTRACTION_FAILED");
  }
  assert.equal((await api.profile()).status, 404);

  assert.equal((await api.post("I learned TypeScript")).status, 201);
  assert.deepEqual(names((await api.profile()).body.profile.skills), ["TypeScript"]);
});

test("the same note sent twice at the same moment is saved once", async (t) => {
  // A slow extractor makes both requests pass the first duplicate check.
  const api = await startApi(t, async (note) => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    return extractWithRules(note);
  });

  const responses = await Promise.all([api.post("I learned Python"), api.post("I learned Python")]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 201]);
  assert.equal((await api.profile()).body.recentChanges.length, 1);
});
