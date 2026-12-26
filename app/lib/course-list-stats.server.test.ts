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

it("counts lessons and enrollments for large IDs of both signs in one batch", () => {
  const { course, user } = seedBaseData(db);
  const largeId = Number(1000000000000000128n);
  for (const id of [largeId, -largeId]) {
    db.insert(courses)
      .values({ ...course, id, slug: id > 0 ? "positive" : "negative" })
      .run();
    const { id: moduleId } = db
      .insert(modules)
      .values({ courseId: id, title: "Module", position: 1 })
      .returning({ id: modules.id })
      .get();
    db.insert(lessons).values({ moduleId, title: "Lesson", position: 1 }).run();
    db.insert(enrollments).values({ courseId: id, userId: user.id }).run();
  }

  const prepare = vi.spyOn(db.$client, "prepare");
  const stats = getCourseListStats([course, { id: largeId }, { id: -largeId }]);
  expect([...stats]).toEqual([
    [course.id, { lessonCount: 0, enrollmentCount: 0 }],
    [largeId, { lessonCount: 1, enrollmentCount: 1 }],
    [-largeId, { lessonCount: 1, enrollmentCount: 1 }],
  ]);
  expect(prepare).toHaveBeenCalledTimes(2);
  for (const [query] of prepare.mock.calls) {
    expect(query).toContain("json_each(?)");
  }
});

it("matches Number-bound module IDs once per course and keeps lesson keys exact", () => {
  const { course } = seedBaseData(db);
  const other = db
    .insert(courses)
    .values({ ...course, id: undefined, slug: "other" })
    .returning()
    .get();

  // Seed exact SQLite integers before any conversion to JS Number.
  const addModule = db.$client.prepare(`
    insert into modules (id, course_id, title, position, created_at)
    values (?, ?, 'Module', 1, '2026')
  `);
  const addLesson = db.$client.prepare(`
    insert into lessons (module_id, title, position, created_at)
    values (?, 'Lesson', 1, '2026')
  `);
  const exact = 1000000000000000128n;
  const max = 9223372036854775807n;
  for (const id of [1n, exact, exact + 1n, max]) {
    addModule.run(id, course.id);
    addLesson.run(id);
  }
  addLesson.run(exact);
  addModule.run(exact - 1n, other.id);
  addLesson.run(exact - 1n);

  // Both neighbors round to exact, and max rounds outside the signed integer
  // range. Both courses match the two lessons on exact. Only one also has 1n.
  const batch = getCourseListStats([course, other]);
  for (const [visible, expected] of [[course, 3], [other, 2]] as const) {
    const single = getCourseListStats([visible]);
    expect(single.get(visible.id)?.lessonCount).toBe(expected);
    expect(batch.get(visible.id)?.lessonCount).toBe(expected);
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
