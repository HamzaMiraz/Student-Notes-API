import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import type { Database } from "./db.ts";
import { ExtractionError, type Extractor } from "./extract/schema.ts";
import { findSameNote, getProfile, saveUpdate } from "./profile.ts";

export const MAX_NOTE_LENGTH = 500;

const studentIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, "Student id may only contain letters, numbers, - and _ (max 64 characters).");

const bodySchema = z.object(
  {
    note: z
      .string({ error: 'Send a JSON body like {"note": "I built a Discord bot"}.' })
      // PostgreSQL text cannot hold the NUL character.
      .transform((text) => text.replaceAll("\0", ""))
      .pipe(
        z
          .string()
          .trim()
          .min(1, "Note is empty. Write a short update first.")
          .max(MAX_NOTE_LENGTH, `Note is too long. Keep it to ${MAX_NOTE_LENGTH} characters or less.`)
          .regex(/\p{L}/u, "Note has no words in it."),
      ),
  },
  { error: 'Send a JSON body like {"note": "I built a Discord bot"} with Content-Type: application/json.' },
);

function sendError(res: Response, status: number, code: string, message: string) {
  res.status(status).json({ error: { code, message } });
}

export function createApp(db: Database, extract: Extractor) {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "20kb" }));

  app.param("id", (_req, res, next, id) => {
    const result = studentIdSchema.safeParse(id);
    if (result.success) next();
    else sendError(res, 400, "INVALID_STUDENT_ID", result.error.issues[0]!.message);
  });

  app.post("/students/:id/updates", async (req, res) => {
    // Bad notes stop here, before any AI call is made.
    const body = bodySchema.safeParse(req.body);
    if (!body.success) return sendError(res, 400, "INVALID_NOTE", body.error.issues[0]!.message);

    const { note } = body.data;
    const studentId = req.params.id;

    // Checked before extraction, so a retry does not cost a second AI call.
    const same = await findSameNote(db.query, studentId, note);
    if (same?.isLatest) {
      res.json({ noteId: same.id, duplicate: true, changes: [] });
      return;
    }

    // Slow part first, outside the database transaction.
    const extraction = await extract(note);
    const result = await saveUpdate(db, studentId, note, extraction);
    res.status(result.duplicate ? 200 : 201).json(result);
  });

  app.get("/students/:id/profile", async (req, res) => {
    const profile = await getProfile(db.query, req.params.id);
    if (!profile) return sendError(res, 404, "STUDENT_NOT_FOUND", "No notes from this student yet.");
    res.json(profile);
  });

  app.use((_req, res) => sendError(res, 404, "NOT_FOUND", "This route does not exist."));

  app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    if (err instanceof ExtractionError) {
      console.error(err.message);
      return sendError(res, 502, "EXTRACTION_FAILED", "Could not read this note right now. Nothing was saved, please try again.");
    }
    if (err?.type === "entity.parse.failed") return sendError(res, 400, "INVALID_JSON", "Request body is not valid JSON.");
    if (err?.type === "entity.too.large") return sendError(res, 413, "BODY_TOO_LARGE", "Request body is too large.");
    if (err?.status >= 400 && err?.status < 500) return sendError(res, err.status, "BAD_REQUEST", "Request could not be read.");
    console.error(err);
    sendError(res, 500, "INTERNAL_ERROR", "Something went wrong on our side.");
  });

  return app;
}
