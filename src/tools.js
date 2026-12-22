import { z } from "zod";
import { q, today, transaction } from "./db.js";
import { MASTERED_AT, schedule } from "./schedule.js";

const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
const fail = (message) => ({ isError: true, content: [{ type: "text", text: message }] });

// Wraps a handler so database errors come back as readable tool errors.
const safe = (fn) => async (args) => {
  try {
    return await fn(args);
  } catch (err) {
    console.error(err);
    return fail(`Something went wrong: ${err.message}`);
  }
};

const MIN_FOR_DRILL = 3;

const CATEGORIES = [
  "question-order", "indirect-question", "verb-tense", "verb-form", "preposition",
  "article", "plural", "word-choice", "word-order", "phrasal-verb", "conditional",
  "missing-word", "pronunciation", "other",
];

const FIELDS = `id, kind, category, wrong, correct, explanation, example, source,
  times_made, streak, next_review, mastered_at IS NOT NULL AS mastered`;

const SORTS = {
  recent: "updated_at DESC, id DESC",
  most_repeated: "times_made DESC, id DESC",
  next_review: "next_review, id",
  alphabetical: "lower(correct), id",
};

const itemId = z.number().int().describe("The item's id (from start_practice or list_items).");
const kind = z.enum(["mistake", "vocabulary"]);
const category = z.enum(CATEGORIES);

export function registerTools(server) {
  server.registerTool("start_practice", {
    title: "Start practice",
    description: "Call this when the learner wants to practice, drill, train or review English. Returns the items to practice and whether to run a drill or a conversation.",
    inputSchema: {
      limit: z.number().int().min(1).max(20).optional().describe("How many items (default 5)."),
      force_drill: z.boolean().optional().describe("True if the learner insists on a drill: fills up with items that aren't due yet."),
      category: category.optional().describe("Only if the learner asks to practice one type."),
    },
    annotations: { readOnlyHint: true },
  }, safe(async ({ limit = 5, force_drill = false, category }) => {
    const day = await today();
    const { rows: items } = await q(
      `SELECT ${FIELDS}, next_review <= $1::date AS due,
         (SELECT count(*) FROM attempts a WHERE a.item_id = items.id)::int AS attempts,
         (SELECT count(*) FROM attempts a WHERE a.item_id = items.id AND a.correct)::int AS right_attempts
       FROM items
       WHERE ($2::boolean OR next_review <= $1::date) AND ($3::text IS NULL OR category = $3)
       ORDER BY (next_review <= $1::date) DESC, times_made DESC, next_review, id
       LIMIT $4`,
      [day, force_drill, category ?? null, limit]
    );
    const drill = items.length >= MIN_FOR_DRILL || (force_drill && items.length > 0);
    return ok({
      today: day,
      mode: drill ? "drill" : "conversation",
      how: drill
        ? "Go one item at a time. Do NOT show the rule, the correct version or the old sentence first: ask something new that makes the learner need it. After each answer call record_answer, then explain briefly. End with a short summary."
        : "Not enough is due for a drill. Tell the learner, pick a fun topic and get them talking (retell a movie, their day, their current book). Work in any items below. At the end, correct their real mistakes and store them with save_items for next time.",
      items,
    });
  }));

  server.registerTool("record_answer", {
    title: "Record answer",
    description: "Save one practice attempt at an item and schedule its next review. Call it right after each answer in a drill. Judge only the item being practiced; unrelated mistakes go to save_items.",
    inputSchema: {
      item_id: itemId,
      answer: z.string().min(1).describe("What the learner said."),
      correct: z.boolean().describe("Did they get THIS item right without help?"),
      note: z.string().optional().describe("Optional short note."),
    },
  }, safe(async ({ item_id, answer, correct, note = "" }) => transaction(async (tq) => {
    const { rows } = await tq(`SELECT * FROM items WHERE id = $1 FOR UPDATE`, [item_id]);
    if (!rows[0]) return fail(`No item with id ${item_id}.`);
    const day = await today(tq);
    const earlier = await tq(`SELECT 1 FROM attempts WHERE item_id = $1 AND day = $2 LIMIT 1`, [item_id, day]);
    await tq(
      `INSERT INTO attempts (item_id, answer, correct, note, day) VALUES ($1, $2, $3, $4, $5)`,
      [item_id, answer.trim(), correct, note.trim(), day]
    );
    const s = schedule({ streak: rows[0].streak, correct, alreadyPracticedToday: earlier.rows.length > 0 });
    if (s.advanced) {
      await tq(
        `UPDATE items SET streak = $2::int, next_review = $3::date + $4::int, updated_at = now(),
           mastered_at = CASE WHEN $2::int >= $5::int THEN coalesce(mastered_at, now()) END
         WHERE id = $1`,
        [item_id, s.streak, day, s.days, MASTERED_AT]
      );
    }
    const { rows: after } = await tq(`SELECT ${FIELDS} FROM items WHERE id = $1`, [item_id]);
    return ok({
      saved: true,
      item: after[0],
      ...(s.advanced ? {} : { info: "Saved. Already practiced today, so this try doesn't move the review date." }),
    });
  })));

  server.registerTool("save_items", {
    title: "Save mistakes and vocabulary",
    description: "Save one or more English mistakes or vocabulary items. First use list_items: if the learner already has an item for the SAME rule (even with a different sentence), pass its id as existing_id so it counts as a repeat instead of a duplicate. Save only real patterns, not fillers ('um', 'like'), false starts or likely voice-typing errors.",
    inputSchema: {
      items: z.array(z.object({
        existing_id: z.number().int().optional().describe("Id of the existing item this repeats. The other fields are then ignored."),
        kind: kind.optional().describe("'mistake': said it, but wrong. 'vocabulary': didn't know the word, or asked to save it."),
        category: category.optional(),
        wrong: z.string().optional().describe("For mistakes: what the learner said, just the relevant part."),
        correct: z.string().optional().describe("The correct version, or the word/phrase itself."),
        explanation: z.string().optional().describe("The rule in one or two simple sentences, or the word's meaning."),
        example: z.string().optional().describe("One example sentence."),
        source: z.string().optional().describe("Where it came from, e.g. 'chat about Parasite' or a book title."),
      })).min(1).max(30),
    },
  }, safe(async ({ items }) => {
    for (const [i, it] of items.entries()) {
      if (it.existing_id !== undefined) continue;
      if (!it.kind || !it.correct?.trim()) return fail(`Item ${i + 1} needs kind and correct. Nothing was saved.`);
      if (it.kind === "mistake" && !it.wrong?.trim()) return fail(`Item ${i + 1} is a mistake, so it needs wrong. Nothing was saved.`);
    }
    return transaction(async (tq) => {
      const day = await today(tq);
      const results = [];
      for (const it of items) {
        let id = it.existing_id;
        if (id === undefined) {
          const { rows } = await tq(
            `SELECT id FROM items WHERE kind = $1 AND lower(correct) = lower($2) AND lower(wrong) = lower($3) LIMIT 1`,
            [it.kind, it.correct.trim(), (it.wrong ?? "").trim()]
          );
          id = rows[0]?.id;
        }
        if (id !== undefined) {
          const { rows } = await tq(
            `UPDATE items SET times_made = times_made + 1, streak = 0, mastered_at = NULL,
               next_review = least(next_review, $2::date + 1), updated_at = now()
             WHERE id = $1 RETURNING ${FIELDS}`,
            [id, day]
          );
          if (!rows[0]) throw new Error(`No item with id ${id}. Nothing was saved.`);
          results.push({ status: "repeated", item: rows[0] });
        } else {
          const { rows } = await tq(
            `INSERT INTO items (kind, category, wrong, correct, explanation, example, source, next_review)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date + 1) RETURNING ${FIELDS}`,
            [it.kind, it.category ?? "other", (it.wrong ?? "").trim(), it.correct.trim(),
              (it.explanation ?? "").trim(), (it.example ?? "").trim(), (it.source ?? "").trim(), day]
          );
          results.push({ status: "added", item: rows[0] });
        }
      }
      return ok(results);
    });
  }));

  server.registerTool("list_items", {
    title: "List and search items",
    description: "List or search what the learner has saved. Use it for 'what mistakes do I have?', 'show my words', 'my question mistakes', 'what is due?' or 'what have I mastered?'. Filters can be combined. Returns the total so you can say if there are more. Pass item_id to see one item with its attempt history.",
    inputSchema: {
      text: z.string().optional().describe("Words to look for in any field."),
      kind: kind.optional(),
      category: category.optional(),
      mastered: z.boolean().optional().describe("true: only mastered. false: only still learning."),
      due: z.boolean().optional().describe("true: only items due for review today."),
      sort: z.enum(["recent", "most_repeated", "next_review", "alphabetical"]).optional().describe("Default recent."),
      offset: z.number().int().min(0).optional().describe("Skip this many, to see the next page."),
      item_id: itemId.optional(),
      limit: z.number().int().min(1).max(100).optional().describe("Default 30."),
    },
    annotations: { readOnlyHint: true },
  }, safe(async ({ text, kind, category, mastered, due, sort = "recent", offset = 0, item_id, limit = 30 }) => {
    if (item_id !== undefined) {
      const { rows } = await q(`SELECT ${FIELDS} FROM items WHERE id = $1`, [item_id]);
      if (!rows[0]) return fail(`No item with id ${item_id}.`);
      const { rows: attempts } = await q(
        `SELECT day, answer, correct, note FROM attempts WHERE item_id = $1 ORDER BY id DESC LIMIT 50`, [item_id]);
      return ok({ ...rows[0], attempts });
    }
    const pattern = text?.trim() ? `%${text.trim().replace(/[\\%_]/g, "\\$&")}%` : null;
    const { rows } = await q(
      `SELECT ${FIELDS}, count(*) OVER ()::int AS total FROM items
       WHERE ($1::text IS NULL OR concat_ws(' ', wrong, correct, explanation, example, source, category) ILIKE $1)
         AND ($2::text IS NULL OR kind = $2)
         AND ($3::text IS NULL OR category = $3)
         AND ($4::boolean IS NULL OR (mastered_at IS NOT NULL) = $4)
         AND ($5::boolean IS NULL OR (next_review <= $6::date) = $5)
       ORDER BY ${SORTS[sort]} LIMIT $7 OFFSET $8`,
      [pattern, kind ?? null, category ?? null, mastered ?? null, due ?? null, await today(), limit, offset]
    );
    return ok({ total: rows[0]?.total ?? 0, showing: rows.length, items: rows.map(({ total, ...item }) => item) });
  }));

  server.registerTool("update_item", {
    title: "Update item",
    description: "Fix an item that was saved wrong. Only the fields you pass are changed.",
    inputSchema: {
      item_id: itemId,
      kind: kind.optional(),
      category: category.optional(),
      wrong: z.string().optional(),
      correct: z.string().min(1).optional(),
      explanation: z.string().optional(),
      example: z.string().optional(),
      source: z.string().optional(),
    },
  }, safe(async ({ item_id, ...fields }) => {
    const keys = ["kind", "category", "wrong", "correct", "explanation", "example", "source"]
      .filter((k) => fields[k] !== undefined);
    if (!keys.length) return fail("Nothing to change. Provide at least one field.");
    const { rows } = await q(
      `UPDATE items SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")}, updated_at = now()
       WHERE id = $1 RETURNING ${FIELDS}`,
      [item_id, ...keys.map((k) => fields[k])]
    );
    return rows[0] ? ok({ updated: rows[0] }) : fail(`No item with id ${item_id}.`);
  }));

  server.registerTool("delete_item", {
    title: "Delete item",
    description: "Permanently delete an item AND its attempts. Only call this after the learner has explicitly confirmed, and pass confirm: true.",
    inputSchema: { item_id: itemId, confirm: z.literal(true).describe("Must be true; confirms the learner asked for permanent deletion.") },
    annotations: { destructiveHint: true },
  }, safe(async ({ item_id }) => {
    const { rows } = await q(`DELETE FROM items WHERE id = $1 RETURNING correct`, [item_id]);
    return rows[0] ? ok({ deleted: rows[0].correct }) : fail(`No item with id ${item_id}.`);
  }));

  server.registerTool("get_progress", {
    title: "Get progress",
    description: "Show the learner's progress: totals, most repeated mistakes, types of mistakes, recently mastered items and recent practice days.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, safe(async () => {
    const day = await today();
    const [totals, top, types, mastered, days] = await Promise.all([
      q(`SELECT count(*)::int AS items,
           count(*) FILTER (WHERE kind = 'mistake')::int AS mistakes,
           count(*) FILTER (WHERE kind = 'vocabulary')::int AS vocabulary,
           count(*) FILTER (WHERE mastered_at IS NOT NULL)::int AS mastered,
           count(*) FILTER (WHERE next_review <= $1::date)::int AS due_today,
           min(next_review) AS next_review
         FROM items`, [day]),
      q(`SELECT id, wrong, correct, category, times_made FROM items
         WHERE kind = 'mistake' AND mastered_at IS NULL ORDER BY times_made DESC, id LIMIT 5`),
      q(`SELECT category, count(*)::int AS items, sum(times_made)::int AS times_made,
           count(*) FILTER (WHERE mastered_at IS NOT NULL)::int AS mastered
         FROM items WHERE kind = 'mistake' GROUP BY category ORDER BY times_made DESC`),
      q(`SELECT id, correct, kind FROM items WHERE mastered_at IS NOT NULL ORDER BY mastered_at DESC LIMIT 5`),
      q(`SELECT day, count(*)::int AS attempts, count(*) FILTER (WHERE correct)::int AS "right"
         FROM attempts GROUP BY day ORDER BY day DESC LIMIT 14`),
    ]);
    return ok({
      today: day, totals: totals.rows[0], most_repeated: top.rows, by_type: types.rows,
      recently_mastered: mastered.rows, practice_days: days.rows,
    });
  }));
}
