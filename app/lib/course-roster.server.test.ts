import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  enrollments,
  lessonProgress,
  LessonProgressStatus,
  lessons,
  modules,
  quizAttempts,
  quizzes,
  UserRole,
  users,
} from "~/db/schema";
import { createTestDb, seedBaseData } from "~/test/setup";
import {
  getCourseRoster,
  getEditorLessons,
  getRosterCounts,
} from "./course-roster.server";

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
  testDb.$client.close();
});

function setupCourse() {
  const { course, user, instructor } = seedBaseData(testDb);
  const courseId = course.id;
  testDb
    .insert(modules)
    .values([
      { id: 1, courseId, title: "Later", position: 2 },
      { id: 2, courseId, title: "Earlier", position: 1 },
    ])
    .run();
  const [a, b, c] = testDb
    .insert(lessons)
    .values([
      { id: 1, moduleId: 1, title: "A", position: 2 },
      { id: 2, moduleId: 2, title: "B", position: 1 },
      { id: 3, moduleId: 1, title: "C", position: 1 },
    ])
    .returning()
    .all();
  return { courseId, userId: user.id, otherId: instructor.id, a, b, c };
}

it("counts every completion once per student and keeps each enrollment", () => {
  const { courseId, userId, otherId, a, b } = setupCourse();
  testDb
    .insert(enrollments)
    .values([
      { courseId, userId, enrolledAt: "first" },
      { courseId, userId: otherId, enrolledAt: "second" },
      { courseId, userId, enrolledAt: "third" },
    ])
    .run();
  const completed = {
    userId,
    lessonId: a.id,
    status: LessonProgressStatus.Completed,
  };
  testDb
    .insert(lessonProgress)
    .values([
      completed,
      completed,
      completed,
      completed,
      { ...completed, lessonId: b.id, status: LessonProgressStatus.InProgress },
      { ...completed, userId: otherId },
    ])
    .run();

  const { students } = getCourseRoster(courseId);
  expect(students.map((s) => [s.enrolledAt, s.progress])).toEqual([
    ["first", 133],
    ["second", 33],
    ["third", 133],
  ]);
});

it("keeps progress and scores for large lesson, quiz and user IDs of both signs", () => {
  const { course } = seedBaseData(testDb);
  const courseId = course.id;
  const { id: moduleId } = testDb
    .insert(modules)
    .values({ courseId, title: "Module", position: 1 })
    .returning()
    .get();
  const large = Number(1000000000000000128n);
  for (const [position, id] of [-large, large].entries()) {
    const title = `Lesson ${position}`;
    testDb.insert(lessons).values({ id, moduleId, title, position }).run();
    testDb
      .insert(quizzes)
      .values({ id, lessonId: id, title, passingScore: 0.5 })
      .run();
    testDb
      .insert(users)
      .values({
        id,
        name: `Student ${position}`,
        email: `student${position}@example.com`,
        role: UserRole.Student,
      })
      .run();
    testDb.insert(enrollments).values({ courseId, userId: id }).run();
    testDb
      .insert(lessonProgress)
      .values({
        userId: id,
        lessonId: id,
        status: LessonProgressStatus.Completed,
      })
      .run();
    testDb
      .insert(quizAttempts)
      .values({ userId: id, quizId: id, score: 0.8, passed: true })
      .run();
  }

  const { students, quizCount } = getCourseRoster(courseId);
  expect(quizCount).toBe(2);
  expect(students.map((s) => s.progress)).toEqual([50, 50]);
  expect(students.map((s) => s.quizScores.map((q) => q.bestScore))).toEqual([
    [0.8, null],
    [null, 0.8],
  ]);
});

it("selects the first quiz and keeps the first best attempt's pass flag", () => {
  const { courseId, userId, otherId, a, b, c } = setupCourse();
  testDb
    .insert(quizzes)
    .values([
      { id: 10, lessonId: a.id, title: "Extra", passingScore: 0.5 },
      { id: 1, lessonId: a.id, title: "First", passingScore: 0.5 },
      { id: 2, lessonId: b.id, title: "Second", passingScore: 0.5 },
      { id: 3, lessonId: c.id, title: "Third", passingScore: 0.5 },
    ])
    .run();
  expect(getCourseRoster(courseId)).toEqual({ students: [], quizCount: 3 });

  testDb
    .insert(enrollments)
    .values([
      { courseId, userId },
      { courseId, userId: otherId },
    ])
    .run();
  testDb
    .insert(quizAttempts)
    .values([
      { userId, quizId: 1, score: 0.3, passed: true },
      { userId, quizId: 1, score: 0.8, passed: false },
      { userId, quizId: 1, score: 0.8, passed: true },
      { userId, quizId: 3, score: 0.7, passed: true },
      { userId, quizId: 3, score: 0.7, passed: false },
      { userId: otherId, quizId: 1, score: 1, passed: true },
    ])
    .run();

  const prepare = vi.spyOn(testDb.$client, "prepare");
  const { students } = getCourseRoster(courseId);
  expect(prepare.mock.calls.length).toBeLessThanOrEqual(4);
  expect(
    students[0].quizScores.map((q) => [
      q.lessonTitle,
      q.quizId,
      q.bestScore,
      q.passed,
    ])
  ).toEqual([
    ["A", 1, 0.8, false],
    ["C", 3, 0.7, true],
    ["B", 2, null, null],
  ]);
  expect(students[1].quizScores[0].bestScore).toBe(1);
  const editor = getCourseRoster(courseId, [b, c, a]);
  expect(editor.students[0].quizScores.map((q) => q.quizId)).toEqual([2, 3, 1]);
});

it("keeps editor quizzes on the initial tree but refreshes counts and progress", () => {
  const { courseId, userId, a } = setupCourse();
  const tree = getEditorLessons([{ id: 1 }, { id: 2 }]);
  const added = testDb
    .insert(lessons)
    .values({ moduleId: 1, title: "New", position: 3 })
    .returning()
    .get();
  testDb
    .insert(quizzes)
    .values({ lessonId: added.id, title: "New quiz", passingScore: 0.5 })
    .run();
  expect(getRosterCounts(courseId)).toEqual({
    lessonCount: 4,
    enrollmentCount: 0,
  });

  testDb.insert(enrollments).values({ courseId, userId }).run();
  testDb
    .insert(lessonProgress)
    .values({ userId, lessonId: a.id, status: LessonProgressStatus.Completed })
    .run();
  const editor = getCourseRoster(courseId, tree);
  expect(editor.quizCount).toBe(0);
  expect(editor.students.map((s) => s.progress)).toEqual([25]);
  expect(getCourseRoster(courseId).quizCount).toBe(1);
});

it("repeats quizzes for colliding modules but counts each matched lesson once", () => {
  const { course, user } = seedBaseData(testDb);
  const exact = 1000000000000000128n;
  const sqlite = testDb.$client;
  for (const [i, moduleId] of [exact, exact + 1n].entries()) {
    sqlite
      .prepare(
        "insert into modules (id, course_id, title, position, created_at) values (?, ?, 'M', ?, 'now')"
      )
      .run(moduleId, course.id, i);
    sqlite
      .prepare(
        "insert into lessons (id, module_id, title, position, created_at) values (?, ?, 'L', 1, 'now')"
      )
      .run(i + 1, moduleId);
    testDb
      .insert(quizzes)
      .values({ lessonId: i + 1, title: "Quiz", passingScore: 0.5 })
      .run();
  }
  testDb
    .insert(enrollments)
    .values({ courseId: course.id, userId: user.id })
    .run();
  testDb
    .insert(lessonProgress)
    .values({
      userId: user.id,
      lessonId: 1,
      status: LessonProgressStatus.Completed,
    })
    .run();
  testDb
    .insert(quizzes)
    .values({ lessonId: 1, title: "Extra", passingScore: 0.5 })
    .run();

  expect(getRosterCounts(course.id).lessonCount).toBe(1);
  const [student] = getCourseRoster(course.id).students;
  expect(student.progress).toBe(100);
  expect(student.quizScores.map((q) => [q.quizId, q.quizTitle])).toEqual([
    [1, "Quiz"],
    [1, "Quiz"],
  ]);
});

it("looks up enrollment users and completions by the bound Number", () => {
  const { courseId } = setupCourse();
  const exact = 1000000000000000128n;
  const sqlite = testDb.$client;
  const ids = [exact, exact + 1n, 9223372036854775807n];
  for (const [i, id] of ids.entries()) {
    sqlite
      .prepare(
        "insert into users (id, name, email, role, created_at) values (?, ?, ?, 'student', 'now')"
      )
      .run(id, `Student ${i}`, `student${i}@example.com`);
    sqlite
      .prepare(
        "insert into enrollments (user_id, course_id, enrolled_at) values (?, ?, 'now')"
      )
      .run(id, courseId);
  }
  sqlite
    .prepare(
      "insert into lesson_progress (user_id, lesson_id, status) values (?, 1, 'completed')"
    )
    .run(exact);
  const { students } = getCourseRoster(courseId);
  expect(students.map((s) => [s.name, s.email, s.progress])).toEqual([
    ["Student 0", "student0@example.com", 33],
    ["Student 0", "student0@example.com", 33],
    ["Unknown", "", 0],
  ]);
});
