import { Module } from '@nestjs/common';
import { ApiKeyGuard } from '../auth/api-key.guard';
import { RelationshipsController } from './relationships.controller';
import { RelationshipsService } from './relationships.service';

@Module({
  controllers: [RelationshipsController],
  providers: [RelationshipsService, ApiKeyGuard],
})
export class TopologyModule {}
