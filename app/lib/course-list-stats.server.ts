import { count, inArray, sql } from "drizzle-orm";
import { db } from "~/db";
import { enrollments, lessons, modules } from "~/db/schema";

type CourseStats = { lessonCount: number; enrollmentCount: number };

// Match reading a module ID as a JS Number and binding it back to SQLite.
// Only the lookup key rounds. The stored lesson foreign key stays exact.
const moduleKey = sql<number>`cast(${modules.id} as real)`;

// Without an index on lessons.module_id, avoid joining every unrelated lesson
// to its module when just one course is visible.
function getSingleCourseStats(courseId: number) {
  const courseModules = sql`from ${modules} where ${modules.courseId} = ${courseId}`;
  // SQLite can compare one or two IDs directly. Keep larger lists in SQLite.
  const firstModules = db.all<{ id: number }>(sql`
    select ${modules.id} ${courseModules} limit 3
  `);
  const ids =
    firstModules.length < 3
      ? firstModules.map(({ id }) => id)
      : sql`(select ${moduleKey} ${courseModules})`;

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

  // Unsafe IDs never round into the safe range. Keep the primary-key join
  // for ordinary IDs and deduplicate only the rounded keys within each course.
  // CROSS JOIN makes SQLite visit those keys first, skipping the second
  // lesson scan when there are none.
  const min = Number.MIN_SAFE_INTEGER;
  const max = Number.MAX_SAFE_INTEGER;
  const lessonCounts = db.all<{ courseId: number; total: number }>(sql`
    select courseId, count(*) as total
    from (
      select ${modules.courseId} as courseId
      from ${lessons}
      inner join ${modules} on ${lessons.moduleId} = ${modules.id}
      where ${lessons.moduleId} between ${min} and ${max}

      union all

      select keys.courseId
      from (
        select distinct ${modules.courseId} as courseId, ${moduleKey} as moduleId
        from ${modules}
        where ${modules.id} < ${min} or ${modules.id} > ${max}
      ) as keys
      cross join ${lessons} on ${lessons.moduleId} = keys.moduleId
    )
    where ${inArray(sql`courseId`, ids)}
    group by courseId
  `);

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
