import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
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

afterEach(() => vi.restoreAllMocks());
afterAll(() => sqlite.close());

async function load(lessonId: string) {
  const url = new URL("https://example.invalid/");
  async function request(userId: number) {
    const cookie = await setCurrentUserId(new Request(url), userId);
    return new Request(url, {
      headers: { Cookie: cookie, "CF-IPCountry": "US" },
    });
  }
  const prepare = vi.spyOn(sqlite, "prepare").mockClear();
  const student = await lesson({
    request: await request(1),
    url,
    params: { slug: "course", lessonId },
    context: new RouterContextProvider(),
    pattern: "/courses/:slug/lessons/:lessonId",
  });
  const studentQueries = prepare.mock.calls.map(([sql]) => sql);
  prepare.mockClear();
  const teacher = await editor({
    request: await request(2),
    url,
    params: { courseId: "1", lessonId },
    context: new RouterContextProvider(),
    pattern: "/instructor/:courseId/lessons/:lessonId/quiz",
  });
  const teacherQueries = prepare.mock.calls.map(([sql]) => sql);
  return {
    student: student.quiz,
    teacher: teacher.existingQuiz,
    studentQueries,
    teacherQueries,
  };
}

it("loads the first quiz once and batches its options without exposing answers", async () => {
  const { student, teacher, studentQueries, teacherQueries } = await load("1");
  for (const queries of [studentQueries, teacherQueries]) {
    expect(queries.filter((sql) => sql.includes("quizzes"))).toHaveLength(1);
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
