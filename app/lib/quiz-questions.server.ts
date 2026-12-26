import { eq, inArray, type SQL } from "drizzle-orm";
import { db } from "~/db";
import { quizOptions, quizQuestions } from "~/db/schema";

function getQuestionsWithOptions<Option extends { questionId: number }>(
  quizId: number,
  readOptions: (filter: SQL) => Option[]
) {
  const inQuiz = eq(quizQuestions.quizId, quizId);
  const questions = db
    .select()
    .from(quizQuestions)
    .where(inQuiz)
    .orderBy(quizQuestions.position, quizQuestions.id)
    .all();

  const byQuestion = new Map<number, Option[]>();
  const result = questions.map((question) => {
    const options: Option[] = [];
    byQuestion.set(question.id, options);
    return { ...question, options };
  });
  if (questions.length === 0) return result;

  // A single key needs no subquery. Larger quizzes still bind just one ID.
  const filter =
    questions.length === 1
      ? eq(quizOptions.questionId, questions[0].id)
      : inArray(
          quizOptions.questionId,
          db.select({ id: quizQuestions.id }).from(quizQuestions).where(inQuiz)
        );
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
