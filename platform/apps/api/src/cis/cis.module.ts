import { Module } from '@nestjs/common';
import { ApiKeyGuard } from '../auth/api-key.guard';
import { CisController } from './cis.controller';
import { CisService } from './cis.service';

@Module({
  controllers: [CisController],
  providers: [CisService, ApiKeyGuard],
})
export class CisModule {}
