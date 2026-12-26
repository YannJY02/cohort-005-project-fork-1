import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  enrollments,
  lessonProgress,
  LessonProgressStatus,
  lessons,
  modules,
  quizAttempts,
  quizzes,
} from "~/db/schema";
import { createTestDb, seedBaseData } from "~/test/setup";
import { getCourseRoster } from "./course-roster.server";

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
