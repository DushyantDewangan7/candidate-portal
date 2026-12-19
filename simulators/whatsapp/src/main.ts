import { simulatorPorts } from '@ph/contracts';
import { clock, createLogger, setTraceService, env, intEnv, onShutdown, startHttp } from '@ph/platform';
import { buildWhatsappSim } from './app';

const logger = createLogger('whatsapp-sim');
setTraceService('whatsapp-sim');
clock.start();
const sim = buildWhatsappSim({ notificationsUrl: env('NOTIFICATIONS_URL', 'http://localhost:4007'), logger });
const server = await startHttp(sim.app, intEnv('PORT', simulatorPorts.whatsapp), logger);
onShutdown(() => {
  server.close();
}, logger);
