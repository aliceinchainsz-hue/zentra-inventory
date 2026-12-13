import { Body, Controller, Get, Inject, Param, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { AuthService } from './auth.js';
import { CredentialEntryService } from './credential-entry.js';

@Controller('api/settings/trendyol/credential-entry')
export class CredentialEntryController {
  constructor(@Inject(AuthService) private readonly auth: AuthService, @Inject(CredentialEntryService) private readonly entry: CredentialEntryService) {}
  @Get() async status(@Req() request: Request) { return this.entry.status(request, await this.auth.require(request, true)); }
  @Post('prepare') async prepare(@Body() body: unknown, @Req() request: Request) { return this.entry.prepare(body, request, await this.auth.require(request, true)); }
  @Post('submit') async submit(@Body() body: unknown, @Req() request: Request) {
    try { return await this.entry.submit(body, request, await this.auth.require(request, true)); }
    finally { if (body && typeof body === 'object') { Reflect.deleteProperty(body, 'apiKey'); Reflect.deleteProperty(body, 'apiSecret'); } }
  }
  @Get('receipts/:id') async receipt(@Param('id') id: string, @Req() request: Request) { return this.entry.receipt(id, request, await this.auth.require(request, true)); }
  @Post('revoke') async revoke(@Body() body:unknown,@Req() request:Request){return this.entry.revoke(body,request,await this.auth.require(request,true));}
  @Post('cancel') async cancel(@Body() body:unknown,@Req() request:Request){return this.entry.cancel(body,request,await this.auth.require(request,true));}
}
