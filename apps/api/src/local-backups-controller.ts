import { Body,Controller,Get,Inject,Param,Post,Req,Res } from '@nestjs/common';
import type { Request,Response } from 'express';
import { AuthService } from './auth.js';
import { LocalBackupsService } from './local-backups.js';
@Controller('api/backups')
export class LocalBackupsController{
 constructor(@Inject(AuthService)private readonly auth:AuthService,@Inject(LocalBackupsService)private readonly backups:LocalBackupsService){}
 @Get('status')async available(@Req()r:Request){await this.auth.require(r,true);return this.backups.available();}
 @Get()async list(@Req()r:Request){const actor=await this.auth.require(r,true);return this.backups.list(actor.id);}
 @Post()async backup(@Req()r:Request,@Body()b:unknown){const actor=await this.auth.require(r,true);return this.backups.create(actor.id,b);}
 @Post('restore-upload')async restore(@Req()r:Request){const actor=await this.auth.require(r,true);return this.backups.upload(actor.id,r.get('Idempotency-Key'),r);}
 @Get(':id')async status(@Param('id')id:string,@Req()r:Request){const actor=await this.auth.require(r,true);return this.backups.status(actor.id,id);}
 @Post(':id/open')async open(@Param('id')id:string,@Req()r:Request){const actor=await this.auth.require(r,true);return this.backups.openRestored(actor.id,id);}
 @Get(':id/download')async download(@Param('id')id:string,@Req()r:Request,@Res()s:Response){const actor=await this.auth.require(r,true),file=await this.backups.download(actor.id,id);return s.download(file.file,file.name);}
}
