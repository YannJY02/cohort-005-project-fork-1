import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { db, getSqlite } from "~/db";
import { setCurrentUserId } from "~/lib/session";
import { loader as lesson } from "./courses.$slug.lessons.$lessonId";
import { loader as editor } from "./instructor.$courseId.lessons.$lessonId.quiz";

vi.mock("~/db", async () => {
  const { drizzle } = await import("drizzle-orm/better-sqlite3");
  const db = drizzle(":memory:");
  return { db, getSqlite: () => db.$client };
});

const sqlite = getSqlite();

beforeAll(() => {
  migrate(db, { migrationsFolder: "drizzle" });
  sqlite.exec(`
    INSERT INTO users (id, name, email, role, created_at) VALUES
      (1, 'Student', 's@example.invalid', 'student', '2026'),
      (2, 'Teacher', 't@example.invalid', 'instructor', '2026');
    INSERT INTO categories (id, name, slug) VALUES (1, 'Category', 'category');
    INSERT INTO courses (id, title, slug, description, sales_copy, instructor_id,
                         category_id, status, created_at, updated_at) VALUES
      (1, 'Course', 'course', '', '', 2, 1, 'published', '2026', '2026');
    INSERT INTO enrollments (user_id, course_id, enrolled_at) VALUES (1, 1, '2026');
    INSERT INTO modules (id, course_id, title, position, created_at)
      VALUES (1, 1, 'Module', 1, '2026');
    INSERT INTO lessons (id, module_id, title, position, created_at) VALUES
      (1, 1, 'A', 1, '2026'), (2, 1, 'B', 2, '2026'), (3, 1, 'C', 3, '2026');
    INSERT INTO quizzes (id, lesson_id, title, passing_score) VALUES
      (1, 1, 'Quiz', .75), (2, 1, 'Duplicate', .5), (3, 2, 'Empty', .5);
    INSERT INTO quiz_questions (id, quiz_id, question_text, question_type, position) VALUES
      (1, 1, 'Last', 'true_false', 2), (3, 1, 'No options', 'multiple_choice', 1),
      (2, 1, 'First', 'multiple_choice', 1), (4, 2, 'Other', 'true_false', 1);
    INSERT INTO quiz_options (id, question_id, option_text, is_correct) VALUES
      (4, 2, 'B', 1), (2, 1, 'True', 1), (1, 2, 'A', 0), (3, 4, 'Other', 1);
  `);
});

afterAll(() => sqlite.close());

async function load(lessonId: string, beforeQuery?: (sql: string) => void) {
  const url = new URL("https://example.invalid/");
  async function request(userId: number) {
    const cookie = await setCurrentUserId(new Request(url), userId);
    return new Request(url, {
      headers: { Cookie: cookie, "CF-IPCountry": "US" },
    });
  }
  // Replay the same change between real SQLite reads for each loader.
  async function read<T>(run: () => Promise<T>) {
    const prepare = sqlite.prepare.bind(sqlite);
    const spy = vi.spyOn(sqlite, "prepare").mockImplementation((sql) => {
      beforeQuery?.(sql);
      return prepare(sql);
    });
    sqlite.exec("BEGIN");
    try {
      const page = await run();
      return { page, queries: spy.mock.calls.map(([sql]) => sql) };
    } finally {
      spy.mockRestore();
      sqlite.exec("ROLLBACK");
    }
  }

  const student = await read(async () =>
    lesson({
      request: await request(1),
      url,
      params: { slug: "course", lessonId },
      context: new RouterContextProvider(),
      pattern: "/courses/:slug/lessons/:lessonId",
    })
  );
  const teacher = await read(async () =>
    editor({
      request: await request(2),
      url,
      params: { courseId: "1", lessonId },
      context: new RouterContextProvider(),
      pattern: "/instructor/:courseId/lessons/:lessonId/quiz",
    })
  );
  return {
    student: student.page.quiz,
    bestAttempt: student.page.bestAttempt,
    teacher: teacher.page.existingQuiz,
    studentQueries: student.queries,
    teacherQueries: teacher.queries,
  };
}

it("selects by lesson, rereads by ID and batches options without exposing answers", async () => {
  const { student, teacher, studentQueries, teacherQueries } = await load("1");
  for (const queries of [studentQueries, teacherQueries]) {
    expect(queries.filter((sql) => sql.includes('from "quizzes"'))).toEqual([
      expect.stringContaining('where "quizzes"."lesson_id" = ?'),
      expect.stringContaining('where "quizzes"."id" = ?'),
    ]);
    expect(queries.filter((sql) => sql.includes("quiz_options"))).toHaveLength(
      1
    );
  }
  expect(studentQueries.join(" ")).not.toContain("is_correct");

  const quiz = { id: 1, title: "Quiz", passingScore: 0.75 };
  const first = {
    id: 2,
    questionText: "First",
    questionType: "multiple_choice",
    position: 1,
  };
  const empty = { ...first, id: 3, questionText: "No options", options: [] };
  const last = {
    id: 1,
    questionText: "Last",
    questionType: "true_false",
    position: 2,
  };
  const a = { id: 1, optionText: "A" };
  const b = { id: 4, optionText: "B" };
  const yes = { id: 2, optionText: "True" };
  expect(student).toStrictEqual({
    ...quiz,
    questions: [
      { ...first, options: [a, b] },
      empty,
      { ...last, options: [yes] },
    ],
  });
  expect(teacher).toStrictEqual({
    ...quiz,
    lessonId: 1,
    questions: [
      {
        ...first,
        quizId: 1,
        options: [
          { ...a, questionId: 2, isCorrect: false },
          { ...b, questionId: 2, isCorrect: true },
        ],
      },
      { ...empty, quizId: 1 },
      {
        ...last,
        quizId: 1,
        options: [{ ...yes, questionId: 1, isCorrect: true }],
      },
    ],
  });
});

it("distinguishes empty and missing quizzes without reading options", async () => {
  const empty = await load("2");
  const missing = await load("3");
  const quiz = { id: 3, title: "Empty", passingScore: 0.5, questions: [] };
  expect(empty.student).toStrictEqual(quiz);
  expect(empty.teacher).toStrictEqual({ ...quiz, lessonId: 2 });
  expect(missing.student).toBeNull();
  expect(missing.teacher).toBeNull();
  for (const page of [empty, missing]) {
    expect(
      [...page.studentQueries, ...page.teacherQueries].join(" ")
    ).not.toContain("quiz_options");
  }
});

it("displays changes made after selecting the quiz by lesson", async () => {
  const { student, teacher } = await load("1", (sql) => {
    if (sql.includes('where "quizzes"."id"')) {
      sqlite.exec(
        "UPDATE quizzes SET title = 'Revised', passing_score = .95 WHERE id = 1"
      );
    }
  });
  for (const quiz of [student, teacher]) {
    expect(quiz).toMatchObject({ id: 1, title: "Revised", passingScore: 0.95 });
  }
});

it("returns null for a replacement but still checks attempts for the original ID", async () => {
  const page = await load("2", (sql) => {
    if (sql.includes('where "quizzes"."id"')) {
      sqlite.exec("UPDATE quizzes SET id = 4 WHERE id = 3");
    }
    if (sql.includes('from "quiz_attempts"')) {
      sqlite.exec(`
        INSERT INTO quizzes (id, lesson_id, title, passing_score) VALUES (3, 3, 'Restored', .5);
        INSERT INTO quiz_attempts (user_id, quiz_id, score, passed, attempted_at)
          VALUES (1, 3, .9, 1, '2026');
      `);
    }
  });
  expect(page.student).toBeNull();
  expect(page.teacher).toBeNull();
  expect(page.bestAttempt).toStrictEqual({ score: 0.9, passed: true });
  for (const queries of [page.studentQueries, page.teacherQueries]) {
    expect(queries.join(" ")).not.toContain("quiz_questions");
  }
});

it("keeps options for a question moved after the question list was read", async () => {
  const { student, teacher } = await load("1", (sql) => {
    if (sql.includes('from "quiz_options"')) {
      sqlite.exec("UPDATE quiz_questions SET quiz_id = 2 WHERE id = 2");
    }
  });
  for (const quiz of [student, teacher]) {
    expect(quiz?.questions[0]).toMatchObject({
      id: 2,
      options: [{ optionText: "A" }, { optionText: "B" }],
    });
  }
});

it("binds each rounded question ID separately, including SQLite's maximum integer", async () => {
  const page = await load("2", (sql) => {
    if (sql.includes('from "quiz_questions"')) {
      sqlite.exec(`
        INSERT INTO quiz_questions (id, quiz_id, question_text, question_type, position) VALUES
          (1000000000000000128, 3, 'First', 'true_false', 1),
          (1000000000000000129, 3, 'Second', 'true_false', 2),
          (9223372036854775807, 3, 'Max', 'true_false', 3);
        INSERT INTO quiz_options (question_id, option_text, is_correct) VALUES
          (1000000000000000128, 'A', 1), (1000000000000000129, 'B', 0),
          (9223372036854775807, 'C', 1);
      `);
    }
  });
  for (const quiz of [page.student, page.teacher]) {
    const options = quiz?.questions.map((q) =>
      q.options.map((o) => o.optionText)
    );
    expect(options).toStrictEqual([["A"], ["A"], []]);
  }
  expect(page.studentQueries.join(" ")).not.toContain("is_correct");
});
