import { simulatorPorts } from '@ph/contracts';
import { clock, createLogger, setTraceService, intEnv, onShutdown, startHttp } from '@ph/platform';
import { buildDepartmentSim } from './app';

const logger = createLogger('department-sim');
setTraceService('department-sim');
clock.start();
const sim = buildDepartmentSim({ logger });
const server = await startHttp(sim.app, intEnv('PORT', simulatorPorts.department), logger);
onShutdown(() => {
  server.close();
}, logger);
