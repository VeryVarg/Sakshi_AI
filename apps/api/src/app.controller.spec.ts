import { AppController } from './app.controller.js';
import type { AppService } from './app.service.js';

describe('AppController', () => {
  it('reports health from the service', async () => {
    const service = { health: async () => ({ status: 'ok', database: 'up' }) } as unknown as AppService;
    const controller = new AppController(service);
    expect(controller.root()).toEqual({ service: 'sakshi-api', status: 'ok' });
    await expect(controller.health()).resolves.toEqual({ status: 'ok', database: 'up' });
  });
});
