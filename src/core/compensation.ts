export interface CompensationStep<T> {
  context: T;
  undo: () => Promise<void>;
}

/**
 * Collects the inverse of each change in execution order. Rollback runs them
 * in reverse and reports every step that failed instead of stopping early.
 */
export class CompensationStack<T> {
  private readonly steps: CompensationStep<T>[] = [];

  defer(context: T, undo: () => Promise<void>): void {
    this.steps.push({ context, undo });
  }

  async rollback(onFailure: (context: T, error: unknown) => string): Promise<string[]> {
    const failures: string[] = [];
    for (const step of [...this.steps].reverse()) {
      try {
        await step.undo();
      } catch (error) {
        const message = onFailure(step.context, error);
        if (message) failures.push(message);
      }
    }
    return failures;
  }
}
