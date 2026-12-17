import { Controller, Get, HttpCode, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ApiKeyGuard, RequirePermission } from '../auth/api-key.guard';
import { requireContentType } from '../common/http';
import { AlertsService, type ListQuery } from './alerts.service';

@Controller('api/v1/alerts')
@UseGuards(ApiKeyGuard)
export class AlertsController {
  constructor(private readonly alerts: AlertsService) {}

  @Get()
  @RequirePermission('data.read')
  list(@Req() req: FastifyRequest, @Query() query: ListQuery) {
    return this.alerts.list(req.principal!, query);
  }

  @Post(':id/acknowledgments')
  @HttpCode(200)
  @RequirePermission('incident.ack')
  async acknowledge(
    @Req() req: FastifyRequest,
    @Param('id') id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    requireContentType(req, 'application/json');
    const result = await this.alerts.acknowledge(
      req.principal!,
      id,
      req.headers['idempotency-key'],
      req.headers['if-match'],
      req.body,
      req.rawBody,
    );
    void reply.status(result.status).header('ETag', `"${result.body.version}"`);
    return result.body;
  }
}
