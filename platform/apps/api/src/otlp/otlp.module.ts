import { Module } from '@nestjs/common';
import { ApiKeyGuard } from '../auth/api-key.guard';
import { OtlpController } from './otlp.controller';
import { OtlpService } from './otlp.service';

@Module({
  controllers: [OtlpController],
  providers: [OtlpService, ApiKeyGuard],
})
export class OtlpModule {}
