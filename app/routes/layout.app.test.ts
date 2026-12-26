import { RouterContextProvider } from "react-router";
import { afterAll, expect, it, vi } from "vitest";
import { db } from "~/db";
import { courses, CourseStatus, modules } from "~/db/schema";
import { setCurrentUserId } from "~/lib/session";
import { seedBaseData } from "~/test/setup";
import { loader } from "./layout.app";

vi.mock("~/db", async () => {
  const { createTestDb } = await import("~/test/setup");
  return { db: createTestDb() };
});

afterAll(() => {
  db.$client.close();
});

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

  const url = new URL("https://example.com/courses");
  const cookie = await setCurrentUserId(new Request(url), user.id);
  const args = {
    request: new Request(url, { headers: { Cookie: cookie } }),
    url,
    pattern: "/courses",
    params: {},
    context: new RouterContextProvider(),
  };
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
