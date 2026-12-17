import { Controller, HttpCode, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ApiKeyGuard, RequirePermission } from '../auth/api-key.guard';
import { requireContentType } from '../common/http';
import { ProblemError } from '../common/problem';
import { type Signal, UndecodableBody } from './codec';
import { OtlpService } from './otlp.service';

// OTLP/HTTP Protobuf routes (contracts/otlp-profile.yaml, ADR-CT-001 GAP-AG-004). Same credential
// as the REST API; the source is the key's only bound source.
@Controller('otlp/v1')
@UseGuards(ApiKeyGuard)
export class OtlpController {
  constructor(private readonly otlp: OtlpService) {}

  @Post('metrics')
  @HttpCode(200)
  @RequirePermission('events.ingest')
  metrics(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    return this.export('metrics', req, reply);
  }

  @Post('logs')
  @HttpCode(200)
  @RequirePermission('events.ingest')
  logs(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    return this.export('logs', req, reply);
  }

  @Post('traces')
  @HttpCode(200)
  @RequirePermission('events.ingest')
  traces(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    return this.export('traces', req, reply);
  }

  private async export(signal: Signal, req: FastifyRequest, reply: FastifyReply): Promise<Buffer> {
    requireContentType(req, 'application/x-protobuf');
    const sources = req.principal!.sourceIds;
    if (sources.length !== 1) {
      throw new ProblemError(403, 'SOURCE_MISMATCH', 'Credential is not bound to exactly one source', {
        detail: 'OTLP routes need an API key bound to exactly one data source',
      });
    }
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    try {
      const result = await this.otlp.export(signal, sources[0]!, body);
      void reply.type('application/x-protobuf');
      return result.body;
    } catch (error) {
      if (error instanceof UndecodableBody) {
        throw new ProblemError(400, 'BAD_REQUEST', 'Bad request', { detail: error.message });
      }
      throw error;
    }
  }
}
