import type { Logger } from '@ph/platform';
import { buildVendorSim } from '../../sms/src/vendor';

/**
 * WhatsApp vendor: same API as the SMS simulator; costlier, practically no rate limit, receipts
 * arrive late (`receiptDelayMs`, default 2 s), `failRate` gets FAILED receipts.
 */
export function buildWhatsappSim(opts: { notificationsUrl: string; logger: Logger }) {
  return buildVendorSim({ component: 'whatsapp', ...opts, defaults: { ratePerSec: 10_000, dropRate: 0, failRate: 0, receiptDelayMs: 2000 } });
}
