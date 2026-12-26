import { sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  courses,
  enrollments,
  lessonProgress,
  LessonProgressStatus,
  lessons,
  modules,
} from "~/db/schema";
import { setCurrentUserId } from "~/lib/session";
import { createTestDb, seedBaseData } from "~/test/setup";
import { loader } from "./dashboard";

let testDb: ReturnType<typeof createTestDb>;

vi.mock("~/db", () => ({
  get db() {
    return testDb;
  },
}));

beforeEach(() => {
  testDb = createTestDb();
});

afterEach(() => {
  vi.restoreAllMocks();
  testDb.$client.close();
});

async function loadDashboard(userId: number) {
  const url = new URL("http://test.invalid/dashboard");
  const cookie = await setCurrentUserId(new Request(url), userId);
  return loader({
    request: new Request(url, { headers: { Cookie: cookie } }),
    url,
    pattern: "/dashboard",
    params: {},
    context: new RouterContextProvider(),
  });
}

it("keeps enrollment order and uses completedAt even with duplicate progress", async () => {
  const { user, course, instructor } = seedBaseData(testDb);
  const enrollment = { userId: user.id, courseId: course.id };
  testDb
    .insert(courses)
    .values({ ...course, id: 2, slug: "empty" })
    .run();
  testDb
    .insert(enrollments)
    .values([
      enrollment,
      { ...enrollment, courseId: 2 },
      { ...enrollment, completedAt: "2026-01-01" },
      enrollment,
      { ...enrollment, userId: instructor.id },
    ])
    .run();
  testDb
    .insert(modules)
    .values([
      { id: 1, courseId: course.id, title: "First", position: 0 },
      { id: 2, courseId: course.id, title: "Second", position: 0 },
    ])
    .run();
  testDb
    .insert(lessons)
    .values([
      { id: 1, moduleId: 2, title: "Later module", position: 0 },
      { id: 2, moduleId: 1, title: "Done", position: 1 },
      { id: 3, moduleId: 1, title: "Resume", position: 1 },
    ])
    .run();

  const done = {
    userId: user.id,
    lessonId: 2,
    status: LessonProgressStatus.Completed,
  };
  const started = { ...done, status: LessonProgressStatus.InProgress };
  testDb
    .insert(lessonProgress)
    .values([
      done,
      started,
      { ...started, lessonId: 3 },
      { ...done, lessonId: 3 },
      done,
      done,
      { ...done, userId: instructor.id, lessonId: 1 },
    ])
    .run();

  const progress = {
    completedLessons: 4,
    totalLessons: 3,
    progress: 133,
    nextLessonId: 3,
  };
  expect(await loadDashboard(user.id)).toMatchObject({
    inProgressCourses: [
      { enrollmentId: 1, ...progress },
      {
        enrollmentId: 2,
        completedLessons: 0,
        totalLessons: 0,
        progress: 0,
        nextLessonId: null,
      },
      { enrollmentId: 4, ...progress },
    ],
    completedCourses: [{ enrollmentId: 3, ...progress }],
  });
});

it("rounds only lookup keys and counts distinct lesson and progress rows per course", async () => {
  const { user, course } = seedBaseData(testDb);
  // These three SQLite integers all become the same JS number.
  const key = 1000000000000000128n;
  testDb
    .insert(courses)
    .values([
      { ...course, id: sql`${key}`, slug: "lookup" },
      { ...course, id: sql`${key + 1n}`, slug: "enrolled" },
    ])
    .run();
  testDb.run(sql`
    INSERT INTO enrollments (user_id, course_id, enrolled_at) VALUES
      (${user.id}, ${course.id}, '2026'),
      (${user.id}, ${key + 1n}, '2026')
  `);
  testDb.run(sql`
    INSERT INTO modules (id, course_id, title, position, created_at) VALUES
      (${key}, ${course.id}, 'First', 1, '2026'),
      (${key + 1n}, ${course.id}, 'Second', 2, '2026'),
      (${key + 2n}, ${key}, 'Other course', 1, '2026')
  `);
  testDb.run(sql`
    INSERT INTO lessons (id, module_id, title, position, created_at) VALUES
      (${key}, ${key}, 'First', 1, '2026'),
      (${key + 1n}, ${key}, 'Second', 2, '2026'),
      (3, ${key + 1n}, 'Unmatched', 1, '2026')
  `);
  testDb.run(sql`
    INSERT INTO lesson_progress (id, user_id, lesson_id, status) VALUES
      (1, ${user.id}, ${key}, 'in_progress'),
      (${key}, ${user.id}, ${key}, 'completed'),
      (${key + 1n}, ${user.id}, ${key}, 'completed'),
      (${key + 2n}, ${user.id}, ${key + 1n}, 'completed')
  `);

  const progress = {
    totalLessons: 2,
    completedLessons: 2,
    progress: 100,
    nextLessonId: Number(key),
  };
  expect((await loadDashboard(user.id)).inProgressCourses).toMatchObject([
    { courseSlug: course.slug, ...progress },
    { courseSlug: "enrolled", ...progress },
  ]);
});

it("finds the last incomplete lesson in a 1,050-lesson course in two reads", async () => {
  const { user, course } = seedBaseData(testDb);
  testDb
    .insert(enrollments)
    .values({ userId: user.id, courseId: course.id })
    .run();
  testDb
    .insert(modules)
    .values({ id: 1, courseId: course.id, title: "Module", position: 0 })
    .run();
  testDb.run(sql`
    WITH RECURSIVE ids(id) AS (VALUES(1) UNION ALL SELECT id + 1 FROM ids WHERE id < 1050)
    INSERT INTO lessons (id, module_id, title, position, created_at)
    SELECT id, 1, 'Lesson', id, '2026-01-01' FROM ids
  `);
  testDb.run(sql`
    INSERT INTO lesson_progress (user_id, lesson_id, status)
    SELECT ${user.id}, id, 'completed' FROM lessons WHERE id < 1050
  `);

  const prepare = vi.spyOn(testDb.$client, "prepare");
  const result = await loadDashboard(user.id);
  expect(prepare.mock.calls.length).toBeLessThanOrEqual(2);
  expect(result.inProgressCourses).toMatchObject([
    {
      completedLessons: 1049,
      totalLessons: 1050,
      progress: 100,
      nextLessonId: 1050,
    },
  ]);
});
