import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { db, getSqlite } from "~/db";
import { setCurrentUserId } from "~/lib/session";
import { loader } from "./instructor.analytics";

const logQuery = vi.hoisted(() => vi.fn<(query: string) => void>());

vi.mock("~/db", async () => {
  const { drizzle } = await import("drizzle-orm/better-sqlite3");
  const db = drizzle(":memory:", { logger: { logQuery } });
  return { db, getSqlite: () => db.$client };
});

beforeAll(() => {
  migrate(db, { migrationsFolder: "drizzle" });
  getSqlite().exec(`
    INSERT INTO users (id, name, email, role, created_at) VALUES
      (1, 'Teacher', 't@example.invalid', 'instructor', '2026'),
      (2, 'A', 'a@example.invalid', 'student', '2026'),
      (3, 'B', 'b@example.invalid', 'student', '2026');
    INSERT INTO categories (id, name, slug) VALUES (1, 'Test', 'test');
    INSERT INTO courses (id, title, slug, description, sales_copy, instructor_id,
                         category_id, status, created_at, updated_at) VALUES
      (1, 'One', 'one', 'One', 'One', 1, 1, 'published', '2026', '2026'),
      (2, 'Two', 'two', 'Two', 'Two', 1, 1, 'published', '2026', '2026');
    INSERT INTO modules (id, course_id, title, position, created_at) VALUES
      (1, 1, 'Intro', 1, '2026');
    INSERT INTO lessons (id, module_id, title, position, created_at) VALUES
      (1, 1, 'Last', 2, '2026'), (2, 1, 'First', 1, '2026');
    INSERT INTO enrollments (user_id, course_id, enrolled_at) VALUES
      (2, 1, '2026'), (2, 1, '2026'), (3, 1, '2026'), (3, 2, '2026');
    INSERT INTO lesson_progress (user_id, lesson_id, status) VALUES
      (2, 2, 'completed'), (2, 2, 'completed');
  `);
});

afterAll(() => {
  getSqlite().close();
});

async function loadCourse(courseId: number) {
  const url = new URL(
    `https://test.invalid/instructor/analytics?course=${courseId}`
  );
  const cookie = await setCurrentUserId(new Request(url), 1);
  const request = new Request(url, { headers: { Cookie: cookie } });
  return loader({ request, url } as Parameters<typeof loader>[0]);
}

it("counts each enrollee and completed lesson once, including students who never started", async () => {
  const { progress, funnel } = await loadCourse(1);
  expect(progress).toEqual({
    enrolledCount: 2,
    totalLessons: 2,
    averageProgressPercent: 25,
    finishedCount: 0,
  });
  expect(funnel?.enrolledCount).toBe(2);
  expect(funnel?.modules[0].lessons).toMatchObject([
    { lessonId: 2, reachedCount: 1, dropFromPrevious: 1 },
    { lessonId: 1, reachedCount: 0, dropFromPrevious: 1 },
  ]);
});

it("keeps the enrollee count when the selected course has no lessons", async () => {
  const { progress, funnel } = await loadCourse(2);
  expect(progress).toEqual({
    enrolledCount: 1,
    totalLessons: 0,
    averageProgressPercent: null,
    finishedCount: 0,
  });
  expect(funnel).toEqual({ enrolledCount: 1, modules: [] });
});

it("includes enrolments and lessons added after the progress read in the funnel", async ({
  onTestFinished,
}) => {
  const sqlite = getSqlite();
  sqlite.exec(`
    INSERT INTO courses (id, title, slug, description, sales_copy, instructor_id,
                         category_id, status, created_at, updated_at) VALUES
      (3, 'Three', 'three', 'Three', 'Three', 1, 1, 'published', '2026', '2026');
    INSERT INTO modules (id, course_id, title, position, created_at) VALUES
      (3, 3, 'Intro', 1, '2026');
    INSERT INTO lessons (id, module_id, title, position, created_at) VALUES
      (3, 3, 'First', 1, '2026');
    INSERT INTO enrollments (user_id, course_id, enrolled_at) VALUES (2, 3, '2026');
    INSERT INTO lesson_progress (user_id, lesson_id, status) VALUES (2, 3, 'completed');
  `);

  onTestFinished(() => {
    logQuery.mockReset();
  });
  logQuery.mockImplementation((query) => {
    if (!query.includes('left join "lesson_progress"')) return;
    // Drizzle logs before execution. Wait for the next statement so the
    // grouped progress read has already returned when the changes land.
    logQuery.mockImplementationOnce(() => {
      sqlite.exec(`
        INSERT INTO enrollments (user_id, course_id, enrolled_at) VALUES (3, 3, '2026');
        INSERT INTO lessons (id, module_id, title, position, created_at) VALUES
          (4, 3, 'New', 2, '2026');
      `);
    });
  });

  const { progress, funnel } = await loadCourse(3);
  expect(progress).toEqual({
    enrolledCount: 1,
    totalLessons: 1,
    averageProgressPercent: 100,
    finishedCount: 1,
  });
  expect(funnel?.enrolledCount).toBe(2);
  expect(funnel?.modules[0].lessons).toMatchObject([
    { lessonId: 3, reachedCount: 1, dropFromPrevious: 1 },
    { lessonId: 4, reachedCount: 0, dropFromPrevious: 1 },
  ]);
});
