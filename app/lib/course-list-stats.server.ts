import { count, eq, inArray, sql } from "drizzle-orm";
import { db } from "~/db";
import { enrollments, lessons, modules } from "~/db/schema";

type CourseStats = { lessonCount: number; enrollmentCount: number };

// Without an index on lessons.module_id, avoid joining every unrelated lesson
// to its module when just one course is visible.
function getSingleCourseStats(courseId: number) {
  const moduleIds = sql`
    select ${modules.id} from ${modules} where ${modules.courseId} = ${courseId}
  `;
  // SQLite can compare one or two IDs directly. Keep larger lists in SQLite.
  const firstModules = db.all<{ id: number }>(sql`${moduleIds} limit 3`);
  const ids =
    firstModules.length < 3
      ? firstModules.map(({ id }) => id)
      : sql`(${moduleIds})`;

  return db.get<CourseStats>(sql`
    select
      (select count(*) from ${lessons}
        where ${inArray(lessons.moduleId, ids)}) as lessonCount,
      (select count(*) from ${enrollments}
        where ${enrollments.courseId} = ${courseId}) as enrollmentCount
  `);
}

function serializeCourseIds(ids: number[]) {
  // JSON.stringify can shorten a large Number to a different SQLite integer.
  // Emit the exact integer a direct Number binding would compare against.
  return ids.every(Number.isSafeInteger)
    ? JSON.stringify(ids)
    : `[${ids.map(BigInt).join(",")}]`;
}

export function getCourseListStats(visibleCourses: readonly { id: number }[]) {
  if (visibleCourses.length === 1) {
    const { id } = visibleCourses[0];
    return new Map([[id, getSingleCourseStats(id)]]);
  }

  const stats = new Map(
    visibleCourses.map(({ id }) => [id, { lessonCount: 0, enrollmentCount: 0 }])
  );
  if (stats.size === 0) return stats;

  // Pass the visible IDs as one parameter for larger course lists.
  const courseIds = [...stats.keys()];
  const ids =
    courseIds.length <= 2
      ? courseIds
      : sql`(select value from json_each(${serializeCourseIds(courseIds)}))`;

  // Count each relation separately so a lesson never multiplies enrollments.
  const lessonCounts = db
    .select({ courseId: modules.courseId, total: count() })
    .from(lessons)
    .innerJoin(modules, eq(lessons.moduleId, modules.id))
    .where(inArray(modules.courseId, ids))
    .groupBy(modules.courseId)
    .all();

  const enrollmentCounts = db
    .select({ courseId: enrollments.courseId, total: count() })
    .from(enrollments)
    .where(inArray(enrollments.courseId, ids))
    .groupBy(enrollments.courseId)
    .all();

  for (const { courseId, total } of lessonCounts) {
    stats.get(courseId)!.lessonCount = total;
  }
  for (const { courseId, total } of enrollmentCounts) {
    stats.get(courseId)!.enrollmentCount = total;
  }
  return stats;
}
