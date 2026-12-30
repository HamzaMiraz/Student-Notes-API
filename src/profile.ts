import type { Database, Query } from "./db.ts";
import type { Category, ExtractedItem, Extraction } from "./extract/schema.ts";
import { cleanName, knownSkill, nameKey } from "./normalize.ts";

type Action = "added" | "updated" | "removed" | "replaced" | "restored";

interface ItemRow {
  id: number;
  category: Category;
  name: string;
  name_key: string;
  status: "active" | "past";
  first_note_id: number;
  last_note_id: number;
}

export interface Change {
  action: Action;
  category: Category;
  name: string;
  previousName?: string;
}

const RECENT_CHANGES = 20;

/** The student's most recent note that says the same thing, ignoring case and punctuation. */
export async function findSameNote(
  query: Query,
  studentId: string,
  text: string,
): Promise<{ id: number; isLatest: boolean } | undefined> {
  const notes = await query<{ id: number; text: string }>(
    "SELECT id, text FROM notes WHERE student_id = $1 ORDER BY id DESC",
    [studentId],
  );
  const index = notes.findIndex((note) => nameKey(note.text) === nameKey(text));
  return index === -1 ? undefined : { id: notes[index]!.id, isLatest: index === 0 };
}

/** Saves a note and merges what was extracted from it into the profile, all or nothing. */
export function saveUpdate(
  db: Database,
  studentId: string,
  text: string,
  extraction: Extraction,
): Promise<{ noteId: number; duplicate: boolean; changes: Change[] }> {
  return db.transaction(async (query) => {
    // Locking the student's row makes two updates for the same student wait for each other.
    await query("INSERT INTO students (id) VALUES ($1) ON CONFLICT DO NOTHING", [studentId]);
    await query("SELECT id FROM students WHERE id = $1 FOR UPDATE", [studentId]);

    // Checked again here because another request may have saved the same note during extraction.
    const same = await findSameNote(query, studentId, text);
    if (same?.isLatest) return { noteId: same.id, duplicate: true, changes: [] };

    await query("SAVEPOINT before_note");
    const [note] = await query<{ id: number }>("INSERT INTO notes (student_id, text) VALUES ($1, $2) RETURNING id", [
      studentId,
      text,
    ]);
    const noteId = note!.id;
    const changes = await mergeItems(query, studentId, noteId, extraction);

    // An older note sent again is a duplicate only if it changes nothing. "I learned Docker" counts
    // again after "I stopped using Docker", because it brings Docker back.
    if (same && changes.length === 0) {
      await query("ROLLBACK TO SAVEPOINT before_note");
      return { noteId: same.id, duplicate: true, changes };
    }
    return { noteId, duplicate: false, changes };
  });
}

async function mergeItems(query: Query, studentId: string, noteId: number, extraction: Extraction): Promise<Change[]> {
  const changes: Change[] = [];

  const loadItems = (category: Category) =>
    query<ItemRow>(
      "SELECT * FROM profile_items WHERE student_id = $1 AND category = $2 ORDER BY last_note_id DESC, id DESC",
      [studentId, category],
    );

  const log = async (itemId: number, change: Change) => {
    await query(
      "INSERT INTO changes (student_id, note_id, item_id, action, item_name, previous_name) VALUES ($1, $2, $3, $4, $5, $6)",
      [studentId, noteId, itemId, change.action, change.name, change.previousName ?? null],
    );
    changes.push(change);
  };

  const insert = async (category: Category, name: string, status: ItemRow["status"]) => {
    const [item] = await query<{ id: number }>(
      `INSERT INTO profile_items (student_id, category, name, name_key, status, first_note_id, last_note_id)
       VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING id`,
      [studentId, category, name, nameKey(name), status, noteId],
    );
    await log(item!.id, { action: status === "active" ? "added" : "removed", category, name });
  };

  const setStatus = async (item: ItemRow, status: ItemRow["status"], action: Action) => {
    await query("UPDATE profile_items SET status = $1, last_note_id = $2 WHERE id = $3", [status, noteId, item.id]);
    await log(item.id, { action, category: item.category, name: item.name });
  };

  const removeItem = async ({ category, name }: ExtractedItem) => {
    const items = await loadItems(category);
    const exact = items.find((item) => item.name_key === nameKey(name));
    if (exact) {
      if (exact.status === "active") await setStatus(exact, "past", "removed");
      return;
    }
    // "no longer want a backend internship" should also match "remote backend internship".
    // Not for skills: dropping "React" must not drop "React Native".
    const similar =
      category === "skill" ? [] : items.filter((item) => item.status === "active" && includesWords(item.name, name));
    if (similar.length === 1) await setStatus(similar[0]!, "past", "removed");
    // Never seen before: "I dropped biology club" still tells us they were in it.
    if (similar.length === 0) await insert(category, name, "past");
    // Several matches: do not guess which one they meant. The note itself is still saved.
  };

  const addItem = async ({ category, name }: ExtractedItem) => {
    const items = await loadItems(category);
    const exact = items.find((item) => item.name_key === nameKey(name));
    if (exact?.status === "past") return setStatus(exact, "active", "restored");

    const goals = category === "goal" ? items.filter((item) => item.status === "active") : [];
    const known = exact ?? goals.find((goal) => includesWords(goal.name, name));
    if (known) {
      // Already on the profile, so nothing to log. Just remember the latest note that mentions it.
      await query("UPDATE profile_items SET last_note_id = $1 WHERE id = $2", [noteId, known.id]);
      return;
    }

    // "backend internship" -> "remote backend internship" is the same goal with more detail.
    const vaguer = goals.find((goal) => includesWords(name, goal.name));
    if (vaguer) {
      await query("UPDATE profile_items SET name = $1, name_key = $2, last_note_id = $3 WHERE id = $4", [
        name,
        nameKey(name),
        noteId,
        vaguer.id,
      ]);
      await log(vaguer.id, { action: "updated", category, name, previousName: vaguer.name });
      return;
    }
    await insert(category, name, "active");
  };

  const items = tidy(extraction.items);
  const removals = items.filter((item) => item.action === "remove");
  const additions = items.filter((item) => item.action === "add");
  const latestGoal = (await loadItems("goal")).find((goal) => goal.status === "active");

  for (const item of removals) await removeItem(item);
  for (const item of additions) await addItem(item);

  // "Changed my mind, I want X instead" without naming the old goal: retire only the latest one,
  // because other goals may still be true. If the wanted goal was already active, nothing is retired.
  const hasNewGoal = changes.some((change) => change.category === "goal" && change.action !== "removed");
  const namedOldGoal = removals.some((item) => item.category === "goal");
  if (extraction.replacesPreviousGoal && hasNewGoal && !namedOldGoal && latestGoal) {
    const old = (await loadItems("goal")).find((goal) => goal.id === latestGoal.id)!;
    if (old.last_note_id !== noteId) await setStatus(old, "past", "replaced");
  }
  return changes;
}

/** One spelling per item, and one entry per item. If a note contradicts itself, the last mention wins. */
function tidy(items: ExtractedItem[]): ExtractedItem[] {
  const unique = new Map<string, ExtractedItem>();
  for (const item of items) {
    const name = (item.category === "skill" && knownSkill(item.name)) || cleanName(item.name);
    if (nameKey(name)) unique.set(`${item.category}:${nameKey(name)}`, { ...item, name });
  }
  return [...unique.values()];
}

function includesWords(longer: string, shorter: string): boolean {
  const words = new Set(nameKey(longer).split(" "));
  return nameKey(shorter)
    .split(" ")
    .every((word) => words.has(word));
}

/** Current profile plus recent changes, or undefined if we have never heard from this student. */
export async function getProfile(query: Query, studentId: string) {
  const students = await query("SELECT id FROM students WHERE id = $1", [studentId]);
  if (students.length === 0) return undefined;

  // Always in the same order: skills, interests, experiences, goals, and oldest first within each.
  const items = await query<ItemRow>(
    `SELECT * FROM profile_items WHERE student_id = $1
     ORDER BY CASE category WHEN 'skill' THEN 1 WHEN 'interest' THEN 2 WHEN 'experience' THEN 3 ELSE 4 END, id`,
    [studentId],
  );
  const active = (category: Category) =>
    items
      .filter((item) => item.category === category && item.status === "active")
      .map((item) => ({ name: item.name, firstNoteId: item.first_note_id, lastNoteId: item.last_note_id }));

  const recent = await query<{
    action: Action;
    category: Category;
    item_name: string;
    previous_name: string | null;
    note_id: number;
    text: string;
    created_at: Date;
  }>(
    `SELECT c.action, i.category, c.item_name, c.previous_name, n.id AS note_id, n.text, n.created_at
     FROM changes c
     JOIN profile_items i ON i.id = c.item_id
     JOIN notes n ON n.id = c.note_id
     WHERE c.student_id = $1
     ORDER BY c.id DESC
     LIMIT $2`,
    [studentId, RECENT_CHANGES],
  );

  return {
    studentId,
    profile: {
      skills: active("skill"),
      interests: active("interest"),
      experiences: active("experience"),
      goals: active("goal"),
    },
    past: items
      .filter((item) => item.status === "past")
      .map((item) => ({ category: item.category, name: item.name, lastNoteId: item.last_note_id })),
    recentChanges: recent.map((row) => ({
      action: row.action,
      category: row.category,
      name: row.item_name,
      ...(row.previous_name ? { previousName: row.previous_name } : {}),
      note: { id: row.note_id, text: row.text },
      at: row.created_at,
    })),
  };
}
