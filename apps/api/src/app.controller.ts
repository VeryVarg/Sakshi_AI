import { Controller, Get } from '@nestjs/common';
import { Auth } from './common/auth/auth.js';
import { AppService } from './app.service.js';

@Controller()
@Auth('public')
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get()
  root() {
    return { service: 'sakshi-api', status: 'ok' };
  }

  /** Liveness + MongoDB readiness, for the load balancer and uptime checks. */
  @Get('health')
  health() {
    return this.appService.health();
  }
}
