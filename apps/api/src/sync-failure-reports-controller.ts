import {Body,Controller,Get,Inject,Post,Req} from '@nestjs/common';
import type {Request} from 'express';
import {AuthService} from './auth.js';
import {SyncFailureReportsService} from './sync-failure-reports.js';
@Controller('api/sync/failures')
export class SyncFailureReportsController {
 constructor(@Inject(AuthService)private readonly auth:AuthService,@Inject(SyncFailureReportsService)private readonly reports:SyncFailureReportsService){}
 @Get()async list(@Req()request:Request){return this.reports.list(await this.auth.require(request));}
 @Post('export')async export(@Body()body:unknown,@Req()request:Request){return this.reports.export(body,await this.auth.require(request));}
}
