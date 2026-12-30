import { errorMessage } from './errors';
import { relocateSkillHome } from './fs-ops';

export interface RelocationStep {
  sourceDir: string;
  targetDir: string;
}

export interface RelocationFailure {
  step: RelocationStep;
  error: unknown;
}

export interface RelocationRun {
  /** Steps that completed before the run stopped. */
  completed: RelocationStep[];
  /** First step that failed, when the run did not finish. */
  failure?: RelocationFailure;
}

/** Execute a relocation plan in order and stop at the first failed step. */
export async function applyRelocationPlan(steps: readonly RelocationStep[]): Promise<RelocationRun> {
  const completed: RelocationStep[] = [];
  for (const step of steps) {
    try {
      await relocateSkillHome(step);
      completed.push(step);
    } catch (error) {
      return { completed, failure: { step, error } };
    }
  }
  return { completed };
}

/**
 * Undo forward relocation steps in reverse order. One readable description is
 * returned per step that could not be moved back.
 */
export async function rollbackRelocationPlan(
  completed: readonly RelocationStep[],
  describe: (step: RelocationStep) => string,
): Promise<string[]> {
  const failures: string[] = [];
  for (const step of [...completed].reverse()) {
    const inverse = { sourceDir: step.targetDir, targetDir: step.sourceDir };
    try {
      await relocateSkillHome(inverse);
    } catch (error) {
      failures.push(describe(inverse) + `（${errorMessage(error)}）`);
    }
  }
  return failures;
}
