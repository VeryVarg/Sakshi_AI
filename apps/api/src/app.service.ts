import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import type { Connection } from 'mongoose';

@Injectable()
export class AppService {
  constructor(@InjectConnection() private readonly connection: Connection) {}

  async health() {
    try {
      if (!this.connection.db) throw new Error('no db');
      await this.connection.db.admin().ping();
      return { status: 'ok', database: 'up' };
    } catch {
      // No connection details in the public response.
      throw new ServiceUnavailableException({ status: 'degraded', database: 'down' });
    }
  }
}
