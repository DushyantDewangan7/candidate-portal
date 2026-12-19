import { simulatorPorts } from '@ph/contracts';
import { clock, createLogger, intEnv, onShutdown, startHttp } from '@ph/platform';
import { createGatewaySimulator } from './simulator';

const logger = createLogger('payment-gateway');
clock.start();

const sim = createGatewaySimulator();
const server = await startHttp(sim.app, intEnv('PORT', simulatorPorts['payment-gateway']), logger);

onShutdown(async () => {
  server.close();
  await sim.idle();
}, logger);
