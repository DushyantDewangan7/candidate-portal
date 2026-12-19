import type { Ctx } from '../context';

export interface Scenario {
  id: number;
  title: string;
  run(ctx: Ctx): Promise<void>;
  /** Puts fault switches back even when the scenario fails. */
  cleanup?(ctx: Ctx): Promise<void>;
}

/** Filled in as each scenario module lands; order is the exam's lifecycle order for `all`. */
export const scenarios: Scenario[] = [];
