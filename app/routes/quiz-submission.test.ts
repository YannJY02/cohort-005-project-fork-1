import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { db, getSqlite } from "~/db";
import { setCurrentUserId } from "~/lib/session";
import { action } from "./courses.$slug.lessons.$lessonId";

vi.mock("~/db", async () => {
  const { drizzle } = await import("drizzle-orm/better-sqlite3");
  const db = drizzle(":memory:");
  return { db, getSqlite: () => db.$client };
});

const sqlite = getSqlite();

beforeAll(() => {
  migrate(db, { migrationsFolder: "drizzle" });
  sqlite.exec(`
    INSERT INTO users (id, name, email, role, created_at)
      VALUES (1, 'Student', 's@example.invalid', 'student', '2026');
    INSERT INTO categories (id, name, slug) VALUES (1, 'Category', 'category');
    INSERT INTO courses (id, title, slug, description, sales_copy, instructor_id,
                         category_id, status, created_at, updated_at)
      VALUES (1, 'Course', 'course', '', '', 1, 1, 'published', '2026', '2026');
    INSERT INTO modules (id, course_id, title, position, created_at)
      VALUES (1, 1, 'Module', 1, '2026');
    INSERT INTO lessons (id, module_id, title, position, created_at)
      VALUES (1, 1, 'Lesson', 1, '2026');
    INSERT INTO quizzes (id, lesson_id, title, passing_score)
      VALUES (1, 1, 'Quiz', .75);
    INSERT INTO quiz_questions (id, quiz_id, question_text, question_type, position) VALUES
      (1, 1, 'A', 'multiple_choice', 2), (2, 1, 'B', 'multiple_choice', 1),
      (3, 1, 'C', 'true_false', 3), (4, 1, 'D', 'true_false', 4),
      (5, 1, 'E', 'unknown', 5), (6, 1, 'F', 'true_false', 6);
    INSERT INTO quiz_options (id, question_id, option_text, is_correct) VALUES
      (12, 1, 'Second', 1), (11, 1, 'First', 1), (20, 2, 'Invalid', 2),
      (21, 2, 'A', '0x1'),
      (32, 3, 'Second', 1), (31, 3, 'First', 1), (40, 4, 'A', '0x1'),
      (41, 4, 'B', 1), (42, 4, 'Later', 1), (51, 5, 'A', 1), (61, 6, 'A', 0);
  `);
});

afterEach(() => vi.restoreAllMocks());
afterAll(() => sqlite.close());

function submit(answers: number[]) {
  return submitQuiz(1, Object.fromEntries(answers.map((id, i) => [i + 1, id])));
}

async function submitQuiz(quizId: number, answers: Record<string, number>) {
  const url = new URL("https://example.invalid/courses/course/lessons/1");
  const cookie = await setCurrentUserId(new Request(url), 1);
  const body = new URLSearchParams({
    intent: "submit-quiz",
    quizId: String(quizId),
  });
  for (const [questionId, optionId] of Object.entries(answers)) {
    body.append(`question-${questionId}`, String(optionId));
  }
  const prepare = vi.spyOn(sqlite, "prepare");
  const result = await action({
    request: new Request(url, {
      method: "POST",
      headers: { Cookie: cookie },
      body,
    }),
    url,
    params: { slug: "course", lessonId: "1" },
    context: new RouterContextProvider(),
    pattern: "/courses/:slug/lessons/:lessonId",
  });
  if (!("quizResult" in result)) throw new Error("Expected a quiz result");
  return {
    quizResult: result.quizResult,
    results: result.quizResult.questionResults,
    reads: prepare.mock.calls.filter(([sql]) => sql.includes("quiz_options")),
  };
}

it("grades large IDs of both signs in one option read", async () => {
  sqlite.exec(`
    INSERT INTO quizzes (id, lesson_id, title, passing_score)
      VALUES (2, 1, 'Large IDs', .75);
    INSERT INTO quiz_questions (id, quiz_id, question_text, question_type, position) VALUES
      (7, 2, 'A', 'multiple_choice', 1),
      (1000000000000000128, 2, 'B', 'multiple_choice', 2),
      (-1000000000000000128, 2, 'C', 'multiple_choice', 3);
    INSERT INTO quiz_options (id, question_id, option_text, is_correct) VALUES
      (71, 7, 'A', 1), (81, 1000000000000000128, 'B', 1),
      (91, -1000000000000000128, 'C', 1);
  `);
  const { quizResult, reads } = await submitQuiz(2, {
    7: 71,
    "1000000000000000128": 81,
    "-1000000000000000128": 91,
  });
  expect(quizResult).toMatchObject({ totalCorrect: 3, score: 1, passed: true });
  expect(reads).toHaveLength(1);
  expect(reads[0][0]).toContain("json_each");
  expect(
    sqlite
      .prepare("SELECT score, passed FROM quiz_attempts WHERE id = ?")
      .get(quizResult.attemptId)
  ).toEqual({ score: 1, passed: 1 });
});

it("keeps the first correct ID, question order and type-specific boolean checks", async () => {
  // '0x1' decodes to true in Drizzle, but does not match SQLite's = 1.
  const { results, reads } = await submit([12, 21, 32, 41, 51, 61]);
  expect(results).toMatchObject([
    { questionId: 2, correctOptionId: 21, correct: true },
    { questionId: 1, correctOptionId: 11, correct: false },
    { questionId: 3, correctOptionId: 31, correct: false },
    { questionId: 4, correctOptionId: 41, correct: true },
    { questionId: 5, correctOptionId: null, correct: false },
    { questionId: 6, correctOptionId: null, correct: false },
  ]);
  expect(reads).toHaveLength(1);
  expect(reads[0][0]).not.toContain("option_text");
});

it("checks later choices if the first nonzero value decodes to false", async () => {
  const { results } = await submit([0, 21]);
  expect(results[0].correctOptionId).toBe(21);
});

it("stops scanning at the last required match even after duplicate matches", async () => {
  // Observe the scan itself, including rows that never reach the result.
  const visited: number[] = [];
  sqlite.function("visit", (id: number) => {
    visited.push(id);
    return 1;
  });
  sqlite.exec(`
    CREATE TEMP VIEW quiz_options AS
    SELECT * FROM main.quiz_options WHERE visit(id)
  `);
  try {
    await submit([11]);
    expect(Math.max(...visited)).toBe(11);
    visited.length = 0;
    const { results } = await submit([0, 0, 31, 41]);
    expect(results[2].correctOptionId).toBe(31);
    expect(results[3].correctOptionId).toBe(41);
    expect(Math.max(...visited)).toBe(41);
  } finally {
    sqlite.exec("DROP VIEW temp.quiz_options");
  }
});

it("skips option reads for unanswered and unsupported questions", async () => {
  const { results, reads } = await submit([0, 0, 0, 0, 51]);
  expect(reads).toHaveLength(0);
  for (const result of results) expect(result.correctOptionId).toBeNull();
});
