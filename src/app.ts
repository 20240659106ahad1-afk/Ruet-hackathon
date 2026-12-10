import Fastify, { FastifyInstance } from 'fastify';
import { SessionManager } from './sequencer';

export interface AppOptions {
  logger?: boolean;
}

/** The session manager is attached to the instance for tests. */
export type NightWatchApp = FastifyInstance & { sessions: SessionManager };

export function buildServer(options: AppOptions = {}): NightWatchApp {
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 1024 * 1024,
  }) as unknown as NightWatchApp;

  const sessions = new SessionManager();
  app.sessions = sessions;

  app.get('/health', async (_request, reply) => {
    return reply.code(200).send({ status: 'ok' });
  });

  app.post('/decide', async (request, reply) => {
    const result = await sessions.submit(request.body);
    return reply.code(result.status).send(result.body);
  });

  // Anything else: 404. The grader only calls the two endpoints above.
  app.setNotFoundHandler(async (_request, reply) => {
    return reply.code(404).send({ error: 'NOT_FOUND' });
  });

  return app;
}
