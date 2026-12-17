import { Controller, HttpCode, Param, Patch, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ApiKeyGuard, RequirePermission } from '../auth/api-key.guard';
import { requireContentType } from '../common/http';
import { RelationshipsService } from './relationships.service';

@Controller('api/v1/topology/relationships')
@UseGuards(ApiKeyGuard)
export class RelationshipsController {
  constructor(private readonly relationships: RelationshipsService) {}

  @Post()
  @HttpCode(201)
  @RequirePermission('topology.write')
  async create(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    requireContentType(req, 'application/json');
    const result = await this.relationships.create(req.principal!, req.headers['idempotency-key'], req.body, req.rawBody);
    void reply
      .status(result.status)
      .header('Location', `/api/v1/topology/relationships/${result.body.id}`)
      .header('ETag', `"${result.body.version}"`);
    return result.body;
  }

  @Patch(':id')
  @RequirePermission('topology.write')
  async patch(@Req() req: FastifyRequest, @Param('id') id: string, @Res({ passthrough: true }) reply: FastifyReply) {
    requireContentType(req, 'application/merge-patch+json');
    const result = await this.relationships.patch(req.principal!, id, req.headers['if-match'], req.body);
    void reply.status(result.status).header('ETag', `"${result.body.version}"`);
    return result.body;
  }
}
