import { env } from '@ph/platform';
import { gatewayClient, type GatewayClient } from './gateway';
import { dodoGateway } from './dodo';

/**
 * PAYMENT_GATEWAY=sim (default): the payment-gateway simulator, with its fault switches; what the
 * scenario runner and the tests use. PAYMENT_GATEWAY=dodo: Dodo Payments, test mode unless
 * DODO_BASE_URL says otherwise, with DODO_API_KEY from .env.
 */
export function gatewayFromEnv(): GatewayClient {
  const kind = env('PAYMENT_GATEWAY', 'sim');
  if (kind === 'dodo') return dodoGateway();
  if (kind !== 'sim') throw new Error(`PAYMENT_GATEWAY must be sim or dodo, not "${kind}"`);
  return gatewayClient();
}
