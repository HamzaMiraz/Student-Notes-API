import { z } from "zod";

export const CATEGORIES = ["skill", "interest", "experience", "goal"] as const;

// The contract every extractor must meet, whether the data came from rules or an AI model.
export const extractionSchema = z.object({
  items: z
    .array(
      z.object({
        category: z.enum(CATEGORIES),
        name: z.string().trim().min(1).max(120),
        action: z.enum(["add", "remove"]),
      }),
    )
    .max(30),
  // True for "I changed my mind, I want X instead", where the old goal is not named.
  replacesPreviousGoal: z.boolean().default(false),
});

export type Category = (typeof CATEGORIES)[number];
export type Extraction = z.infer<typeof extractionSchema>;
export type ExtractedItem = Extraction["items"][number];
export type Extractor = (note: string) => Promise<Extraction>;

/** The extractor failed or returned something we cannot trust. */
export class ExtractionError extends Error {}
