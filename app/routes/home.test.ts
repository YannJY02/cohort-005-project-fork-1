import { RouterContextProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { categories, courses, CourseStatus, lessons, modules } from "~/db/schema";
import { createTestDb, seedBaseData } from "~/test/setup";
import { loader } from "./home";

let db: ReturnType<typeof createTestDb>;
vi.mock("~/db", () => ({
  get db() {
    return db;
  },
}));

function loadHome() {
  const url = new URL("https://example.test/");
  return loader({
    request: new Request(url),
    url,
    params: {},
    pattern: "/",
    context: new RouterContextProvider(),
  });
}

describe("home course catalog", () => {
  beforeEach(() => {
    db = createTestDb();
  });

  afterEach(() => {
    db.$client.close();
  });

  it("counts unused categories even when no courses are published", async () => {
    seedBaseData(db);
    db.update(courses).set({ status: CourseStatus.Draft }).run();
    expect(await loadHome()).toMatchObject({
      featuredCourses: [],
      totalCourses: 0,
      totalCategories: 1,
    });
  });

  it.each([
    [1, CourseStatus.Draft],
    [4, CourseStatus.Published],
  ] as const)(
    "keeps the featured total when course %i becomes %s after selection",
    async (id, status) => {
      const { course } = seedBaseData(db);
      db.insert(courses)
        .values([
          { ...course, id: 2, slug: "second" },
          { ...course, id: 3, slug: "third" },
          { ...course, id: 4, slug: "fourth", status: CourseStatus.Draft },
        ])
        .run();

      // Change the catalog between the featured read and the next statement.
      const prepare = db.$client.prepare.bind(db.$client);
      vi.spyOn(db.$client, "prepare")
        .mockImplementationOnce(prepare)
        .mockImplementationOnce((sql) => {
          prepare("UPDATE courses SET status = ? WHERE id = ?").run(status, id);
          db.$client.exec(
            "INSERT INTO categories (name, slug) VALUES ('New', 'new')"
          );
          return prepare(sql);
        });

      const result = await loadHome();
      expect(result.featuredCourses.map((c) => c.id)).toEqual([1, 2, 3]);
      expect(result.totalCourses).toBe(3);
      expect(result.totalCategories).toBe(2);
      expect(result.featuredCourses[0]).not.toHaveProperty("totalCourses");
    }
  );

  it("caps the total at 50 and preserves newest-first order across ties", async () => {
    const { course, category, instructor } = seedBaseData(db);
    db.insert(categories).values({ name: "Empty", slug: "empty" }).run();
    const newest = new Date(Date.parse(course.createdAt) + 1000).toISOString();
    db.insert(courses)
      .values([
        ...Array.from({ length: 49 }, (_, i) => ({
          ...course,
          id: i + 2,
          slug: `course-${i + 2}`,
        })),
        { ...course, id: 51, slug: "newest", createdAt: newest },
        {
          ...course,
          id: 52,
          slug: "archive",
          createdAt: newest,
          status: CourseStatus.Archived,
        },
      ])
      .run();
    db.insert(modules)
      .values([
        { courseId: 1, title: "Empty", position: 1 },
        { courseId: 2, title: "Two", position: 1 },
        { courseId: 3, title: "Outside featured", position: 1 },
        { courseId: 2, title: "Second module", position: 2 },
      ])
      .run();
    db.insert(lessons)
      .values([
        { moduleId: 2, title: "Lesson", position: 1 },
        { moduleId: 3, title: "Other", position: 1 },
        { moduleId: 4, title: "Another lesson", position: 1 },
      ])
      .run();

    const result = await loadHome();
    expect(result.totalCourses).toBe(50);
    expect(result.totalCategories).toBe(2);
    expect(result.featuredCourses.map((c) => [c.id, c.lessonCount])).toEqual([
      [51, 0],
      [1, 0],
      [2, 2],
    ]);
    expect(result.featuredCourses[1]).toMatchObject({
      salesCopy: course.salesCopy,
      categoryName: category.name,
      instructorName: instructor.name,
    });
  });

  it("matches rounded module keys once per featured course and keeps lesson keys exact", async () => {
    const { course } = seedBaseData(db);
    // Bind BigInts to seed exact SQLite integers before the loader runs.
    const addModule = db.$client.prepare(`
      INSERT INTO modules (id, course_id, title, position, created_at)
      VALUES (?, ?, 'Module', 1, '2026')
    `);
    const addLesson = db.$client.prepare(`
      INSERT INTO lessons (module_id, title, position, created_at)
      VALUES (?, 'Lesson', 1, '2026')
    `);
    const exact = 1000000000000000128n;
    const max = 9223372036854775807n;
    for (const id of [1n, exact, exact + 1n, max]) {
      addModule.run(id, course.id);
      addLesson.run(id);
    }
    addLesson.run(exact);

    // Both neighbors round to exact. The maximum rounds out of range.
    expect((await loadHome()).featuredCourses).toMatchObject([
      { id: course.id, lessonCount: 3 },
    ]);

    const other = db
      .insert(courses)
      .values({ ...course, id: undefined, slug: "other" })
      .returning()
      .get();
    addModule.run(exact - 1n, other.id);
    addLesson.run(exact - 1n);
    expect((await loadHome()).featuredCourses).toMatchObject([
      { id: course.id, lessonCount: 3 },
      { id: other.id, lessonCount: 2 },
    ]);
  });

  it("counts lessons across 1,050 modules without exceeding SQLite's expression depth", async () => {
    const { course } = seedBaseData(db);
    db.insert(modules)
      .values(
        Array.from({ length: 1050 }, (_, position) => ({
          courseId: course.id,
          title: "Module",
          position,
        }))
      )
      .run();
    db.$client.exec(`
      INSERT INTO lessons (module_id, title, position, created_at)
      SELECT id, 'Lesson', 1, created_at FROM modules
    `);

    expect((await loadHome()).featuredCourses).toMatchObject([
      { id: course.id, lessonCount: 1050 },
    ]);
  });
});
