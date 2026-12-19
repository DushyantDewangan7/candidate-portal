import { simulatorPorts } from '@ph/contracts';
import { clock, createLogger, setTraceService, env, intEnv, onShutdown, startHttp } from '@ph/platform';
import { buildSmsSim } from './app';

const logger = createLogger('sms-sim');
setTraceService('sms-sim');
clock.start();
const sim = buildSmsSim({ notificationsUrl: env('NOTIFICATIONS_URL', 'http://localhost:4007'), logger });
const server = await startHttp(sim.app, intEnv('PORT', simulatorPorts.sms), logger);
onShutdown(() => {
  server.close();
}, logger);
