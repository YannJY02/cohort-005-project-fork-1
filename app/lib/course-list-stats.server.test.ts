import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { courses, enrollments, lessons, modules } from "~/db/schema";
import { createTestDb, seedBaseData } from "~/test/setup";
import { getCourseListStats } from "./course-list-stats.server";

let db: ReturnType<typeof createTestDb>;
vi.mock("~/db", () => ({
  get db() {
    return db;
  },
}));

beforeEach(() => {
  db = createTestDb();
});

afterEach(() => {
  db.$client.close();
});

it("skips both counts for an empty list", () => {
  const prepare = vi.spyOn(db.$client, "prepare");
  expect(getCourseListStats([]).size).toBe(0);
  expect(prepare).not.toHaveBeenCalled();
});

it("counts lessons and duplicate enrollments independently for visible courses", () => {
  const { course, user } = seedBaseData(db);
  const [empty, noModules, other] = db
    .insert(courses)
    .values(
      ["empty", "no-modules", "other"].map((slug) => ({
        ...course,
        id: undefined,
        slug,
      }))
    )
    .returning()
    .all();
  const [first, second, , unrelated] = db
    .insert(modules)
    .values(
      [course, course, empty, other].map(({ id }, position) => ({
        courseId: id,
        position,
        title: "Module",
      }))
    )
    .returning()
    .all();
  db.insert(lessons)
    .values(
      [first, first, second, unrelated].map(({ id }, position) => ({
        moduleId: id,
        position,
        title: "Lesson",
      }))
    )
    .run();
  db.insert(enrollments)
    .values(
      [course, course, noModules, other].map(({ id }) => ({
        courseId: id,
        userId: user.id,
      }))
    )
    .run();

  const stats = getCourseListStats([empty, course, noModules]);
  expect([...stats]).toEqual([
    [empty.id, { lessonCount: 0, enrollmentCount: 0 }],
    [course.id, { lessonCount: 3, enrollmentCount: 2 }],
    [noModules.id, { lessonCount: 0, enrollmentCount: 1 }],
  ]);
  for (const visible of [empty, course, noModules]) {
    expect(getCourseListStats([visible]).get(visible.id)).toEqual(
      stats.get(visible.id)
    );
  }
});

it("uses two queries even with 1,100 courses and 1,050 modules in one course", () => {
  const { course } = seedBaseData(db);
  const others = db
    .insert(courses)
    .values(
      Array.from({ length: 1099 }, (_, i) => ({
        ...course,
        id: undefined,
        slug: `course-${i}`,
      }))
    )
    .returning({ id: courses.id })
    .all();
  const last = others.at(-1)!;
  const courseModules = db
    .insert(modules)
    .values(
      Array.from({ length: 1050 }, (_, position) => ({
        courseId: last.id,
        position,
        title: "Module",
      }))
    )
    .returning({ id: modules.id })
    .all();
  db.insert(lessons)
    .values(
      courseModules.map(({ id }) => ({
        moduleId: id,
        position: 1,
        title: "Lesson",
      }))
    )
    .run();

  const prepare = vi.spyOn(db.$client, "prepare");
  const stats = getCourseListStats([course, ...others]);
  expect(stats.size).toBe(1100);
  expect(stats.get(last.id)?.lessonCount).toBe(1050);
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(getCourseListStats([last]).get(last.id)?.lessonCount).toBe(1050);
});
