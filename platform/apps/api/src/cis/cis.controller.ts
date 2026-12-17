import { Controller, Get, HttpCode, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ApiKeyGuard, RequirePermission } from '../auth/api-key.guard';
import { requireContentType } from '../common/http';
import { CisService, type ListQuery } from './cis.service';

@Controller('api/v1/cis')
@UseGuards(ApiKeyGuard)
export class CisController {
  constructor(private readonly cis: CisService) {}

  @Get()
  @RequirePermission('data.read')
  list(@Req() req: FastifyRequest, @Query() query: ListQuery) {
    return this.cis.list(req.principal!, query);
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('ci.write')
  async create(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    requireContentType(req, 'application/json');
    const result = await this.cis.create(req.principal!, req.headers['idempotency-key'], req.body, req.rawBody);
    void reply
      .status(result.status)
      .header('Location', `/api/v1/cis/${result.body.id}`)
      .header('ETag', `"${result.body.version}"`);
    return result.body;
  }

  @Patch(':id')
  @RequirePermission('ci.write')
  async patch(@Req() req: FastifyRequest, @Param('id') id: string, @Res({ passthrough: true }) reply: FastifyReply) {
    requireContentType(req, 'application/merge-patch+json');
    const result = await this.cis.patch(req.principal!, id, req.headers['if-match'], req.body);
    void reply.status(result.status).header('ETag', `"${result.body.version}"`);
    return result.body;
  }
}
