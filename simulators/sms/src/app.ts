import type { Logger } from '@ph/platform';
import { buildVendorSim } from './vendor';

/** SMS vendor: 100 accepted per rolling second, receipts after ~200 ms, `dropRate` silently lost. */
export function buildSmsSim(opts: { notificationsUrl: string; logger: Logger }) {
  return buildVendorSim({ component: 'sms', ...opts, defaults: { ratePerSec: 100, dropRate: 0, failRate: 0, receiptDelayMs: 200 } });
}
