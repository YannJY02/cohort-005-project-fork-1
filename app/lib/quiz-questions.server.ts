import { eq, sql, type SQL } from "drizzle-orm";
import { db } from "~/db";
import { quizOptions, quizQuestions } from "~/db/schema";

function getQuestionsWithOptions<Option extends { questionId: number }>(
  quizId: number,
  readOptions: (filter: SQL) => Option[]
) {
  const questions = db
    .select()
    .from(quizQuestions)
    .where(eq(quizQuestions.quizId, quizId))
    .orderBy(quizQuestions.position, quizQuestions.id)
    .all();

  // Distinct SQLite IDs can round to the same Number. Preserve the original
  // per-question binding in that case, and skip batching for a single row.
  if (
    questions.length <= 1 ||
    questions.some((q) => !Number.isSafeInteger(q.id))
  ) {
    return questions.map((question) => ({
      ...question,
      options: readOptions(eq(quizOptions.questionId, question.id)),
    }));
  }

  const byQuestion = new Map<number, Option[]>();
  const result = questions.map((question) => {
    const options: Option[] = [];
    byQuestion.set(question.id, options);
    return { ...question, options };
  });

  // Keep the IDs we read even if a question has since moved to another quiz.
  const ids = JSON.stringify([...byQuestion.keys()]);
  const filter = sql`${quizOptions.questionId} in (select value from json_each(${ids}))`;
  for (const option of readOptions(filter)) {
    byQuestion.get(option.questionId)?.push(option);
  }
  return result;
}

export function getStudentQuizQuestions(quizId: number) {
  const questions = getQuestionsWithOptions(quizId, (filter) =>
    db
      .select({
        id: quizOptions.id,
        questionId: quizOptions.questionId,
        optionText: quizOptions.optionText,
      })
      .from(quizOptions)
      .where(filter)
      .orderBy(quizOptions.id)
      .all()
  );
  return questions.map(
    ({ id, questionText, questionType, position, options }) => ({
      id,
      questionText,
      questionType,
      position,
      options: options.map(({ id, optionText }) => ({ id, optionText })),
    })
  );
}

export function getInstructorQuizQuestions(quizId: number) {
  return getQuestionsWithOptions(quizId, (filter) =>
    db.select().from(quizOptions).where(filter).orderBy(quizOptions.id).all()
  );
}
