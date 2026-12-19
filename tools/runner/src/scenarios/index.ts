import type { Ctx } from '../context';
import { s01 } from './s01-payment';
import { s02 } from './s02-allocation';
import { s03, s04, s05, s06 } from './cards';
import { s07, s08, s15, s16 } from './scanning';
import { s09, s10, s11, s12, s13, s14, s17, s18 } from './results';

export interface Scenario {
  id: number;
  title: string;
  run(ctx: Ctx): Promise<void>;
  /** Puts fault switches back even when the scenario fails. */
  cleanup?(ctx: Ctx): Promise<void>;
}

/** In the exam's lifecycle order, which is the order `all` runs them in. */
export const scenarios: Scenario[] = [s01, s02, s04, s05, s06, s03, s07, s16, s08, s15, s09, s11, s12, s10, s13, s14, s17, s18];
