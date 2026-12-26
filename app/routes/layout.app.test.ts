import { RouterContextProvider } from "react-router";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { db } from "~/db";
import { courses, CourseStatus, modules } from "~/db/schema";
import { setCurrentUserId } from "~/lib/session";
import { seedBaseData } from "~/test/setup";
import { loader } from "./layout.app";

vi.mock("~/db", async () => {
  const { createTestDb } = await import("~/test/setup");
  return { db: createTestDb() };
});

beforeEach(() => {
  db.$client.exec("BEGIN");
  return () => {
    db.$client.exec("ROLLBACK");
  };
});

afterAll(() => {
  db.$client.close();
});

async function loaderArgs(userId: number) {
  const url = new URL("https://example.com/courses");
  const cookie = await setCurrentUserId(new Request(url), userId);
  return {
    request: new Request(url, { headers: { Cookie: cookie } }),
    url,
    pattern: "/courses",
    params: {},
    context: new RouterContextProvider(),
  };
}

it("counts lessons and completion records for the user's three latest courses", async () => {
  const { user, instructor, course } = seedBaseData(db);
  db.insert(courses)
    .values([
      { ...course, id: 2, slug: "old" },
      { ...course, id: 3, slug: "archived", status: CourseStatus.Archived },
      { ...course, id: 4, slug: "long" },
    ])
    .run();
  db.insert(modules)
    .values(
      [course.id, 2, 3, 4].map((id) => ({
        id,
        courseId: id,
        position: 1,
        title: "Module",
      }))
    )
    .run();

  const args = await loaderArgs(user.id);
  expect((await loader(args)).recentCourses).toEqual([]);

  db.$client.exec(`
    INSERT INTO lessons (id, module_id, title, position, created_at) VALUES
      (11, 1, 'A', 1, '2026'), (12, 1, 'B', 2, '2026'), (13, 1, 'C', 3, '2026'),
      (21, 2, 'A', 1, '2026'), (31, 3, 'A', 1, '2026');
    WITH RECURSIVE positions(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM positions WHERE n<1050)
    INSERT INTO lessons (id, module_id, title, position, created_at)
      SELECT 1000+n, 4, 'Lesson', n, '2026' FROM positions;

    INSERT INTO lesson_progress (user_id, lesson_id, status) VALUES
      (${user.id}, 11, 'completed'), (${user.id}, 21, 'completed'),
      (${user.id}, 11, 'completed'), (${user.id}, 12, 'completed'),
      (${user.id}, 13, 'completed'), (${user.id}, 1001, 'in_progress'),
      (${user.id}, 31, 'not_started'),
      (${instructor.id}, 31, 'completed'), (${instructor.id}, 21, 'completed');
  `);

  expect((await loader(args)).recentCourses).toMatchObject([
    { courseId: 3, completedLessons: 0, totalLessons: 1, progress: 0 },
    { courseId: 4, completedLessons: 0, totalLessons: 1050, progress: 0 },
    { courseId: 1, completedLessons: 4, totalLessons: 3, progress: 133 },
  ]);
});

it("keeps activity order exact when adjacent IDs share a progress lookup key", async () => {
  const { user, course } = seedBaseData(db);
  db.insert(courses).values({ ...course, id: 2, slug: "second" }).run();

  const key = 2n ** 53n;
  const adjacent = key + 1n;
  db.$client.exec(`
    INSERT INTO modules (id, course_id, title, position, created_at) VALUES
      (1, 1, 'A', 1, '2026'), (${key}, 1, 'B', 2, '2026'),
      (${adjacent}, 2, 'C', 1, '2026');
    INSERT INTO lessons (id, module_id, title, position, created_at) VALUES
      (11, 1, 'A', 1, '2026'), (${key}, ${key}, 'B', 1, '2026'),
      (${adjacent}, ${key}, 'C', 2, '2026'), (21, ${adjacent}, 'D', 1, '2026');
    INSERT INTO lesson_progress (id, user_id, lesson_id, status) VALUES
      (1, ${user.id}, ${key}, 'completed'), (2, ${user.id}, ${key}, 'completed'),
      (${key}, ${user.id}, ${adjacent}, 'completed'),
      (${adjacent}, ${user.id}, 21, 'completed');
  `);

  // Both courses look up module "key". Its two lessons share a lookup
  // key too, so the two completions on that key count once each per course.
  const args = await loaderArgs(user.id);
  expect((await loader(args)).recentCourses).toMatchObject([
    { courseId: 2, completedLessons: 2, totalLessons: 2, progress: 100 },
    { courseId: 1, completedLessons: 2, totalLessons: 3, progress: 67 },
  ]);
});
