# Student Notes API

Students send short notes. The API pulls out skills, interests, experiences and goals, merges them into a profile, and keeps a log of which note changed what.

Node.js, TypeScript, Express, Zod and PostgreSQL.

## Run it

You need **Node.js 22.18 or newer** (`node -v`). There is nothing else to set up: `npm install` includes [PGlite](https://pglite.dev), which is PostgreSQL running inside Node, and Node runs the TypeScript files directly, so there is no build step.

```bash
npm install
npm start          # http://localhost:3000
npm test
npm run typecheck
```

By default a free, offline, rule-based extractor reads the notes. To change the defaults, copy `.env.example` to `.env`:

- `GEMINI_API_KEY`: use Gemini to read the notes.
- `DATABASE_URL`: use your own PostgreSQL server. The tables are created on first start.

## Try it

```bash
curl -X POST http://localhost:3000/students/sami/updates \
  -H "Content-Type: application/json" \
  -d '{"note": "I dropped biology club, built a Discord bot in TypeScript, and now want a remote backend internship."}'

curl http://localhost:3000/students/sami/profile
```

On Windows PowerShell:

```powershell
Invoke-RestMethod -Method Post http://localhost:3000/students/sami/updates -ContentType "application/json" -Body '{"note": "I built a Discord bot in TypeScript"}'
Invoke-RestMethod http://localhost:3000/students/sami/profile | ConvertTo-Json -Depth 5
```

### `POST /students/:id/updates`

The first note creates the student. The response lists what changed:

```json
{
  "noteId": 1,
  "duplicate": false,
  "changes": [
    { "action": "removed", "category": "experience", "name": "biology club" },
    { "action": "added", "category": "skill", "name": "TypeScript" },
    { "action": "added", "category": "experience", "name": "Discord bot" },
    { "action": "added", "category": "goal", "name": "remote backend internship" }
  ]
}
```

| Status | When |
| --- | --- |
| 201 | Note saved. `changes` is empty if nothing new was found in it. |
| 200 | The student already sent this note and it changes nothing, so it was not saved again (`duplicate: true`). |
| 400 | Invalid JSON, invalid student id, or a note that is missing, blank or over 500 characters. |
| 413 | Request body over 20 KB. |
| 502 | The AI call failed or returned something unusable. Nothing was saved, so it is safe to retry. |

Errors always look like `{ "error": { "code": "INVALID_NOTE", "message": "Note is empty. Write a short update first." } }`.

### `GET /students/:id/profile`

Returns the current `profile`, `past` items (dropped or replaced), and the last 20 `recentChanges`, each with the note that caused it. Unknown students get a 404.

## How it works

| Table | Holds |
| --- | --- |
| `students` | One row per student. |
| `notes` | Every note as it was written. Never edited. |
| `profile_items` | The current profile, one row per item, marked `active` or `past`. |
| `changes` | Append-only log linking each change to its note and item. |

What happens when notes overlap or conflict:

- **Duplicates.** Names are compared without case, punctuation or a leading "a/the/my", and common skill aliases are merged (`ts` is TypeScript). A unique constraint in the database backs this up. A note that was sent before is not saved again unless it changes something: "I learned Docker" counts a second time after "I stopped using Docker".
- **Dropped items** become `past`. Nothing is deleted, and mentioning the item again restores it.
- **More detail on a goal.** "backend internship" followed by "remote backend internship" updates the same goal.
- **A changed mind.** A student can have several goals, so a new goal does not remove old ones. "I changed my mind, I want X" replaces only the most recent goal. "X instead of Y" replaces Y.
- **Two requests at once.** Extraction runs first, then the note and its changes are saved in one transaction that checks for a duplicate again. The student's row is locked, so two updates for one student run one after the other.

AI replies are checked against the same Zod schema as everything else before they reach the database.

```
src/server.ts          starts the app, picks the extractor
src/app.ts             routes, input checks, error responses
src/profile.ts         merges notes into the profile, reads it back
src/db.ts              tables and transactions
src/normalize.ts       spelling and duplicate matching
src/extract/           rules.ts (default), ai.ts (Gemini), schema.ts (shared contract)
tests/api.test.ts      tests against the real HTTP server
```

## Known limits

- The rule-based extractor only understands simple English sentences and a fixed list of skills. "I made dinner" becomes an experience called "dinner". The Gemini option handles freer text better, but it is slower (up to about 7 seconds in testing), its answers can vary, and the free tier has a rate limit. Hitting that limit returns a 502.
- Reworded experiences ("Discord bot" and "bot for Discord servers") are stored as two items.
- There is no login, as the brief asked, so anyone can read or update any student id.
