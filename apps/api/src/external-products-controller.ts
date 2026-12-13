import { Body, Controller, Get, Headers, Inject, Param, Patch, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AuthService } from './auth.js';
import { ExternalProductsService } from './external-products.js';
import { ExternalReadService } from './external-read-service.js';

@Controller('api/inventory/external-drafts')
export class ExternalProductsController {
  constructor(@Inject(AuthService) private readonly auth: AuthService, @Inject(ExternalProductsService) private readonly drafts: ExternalProductsService,@Inject(ExternalReadService)private readonly reader:ExternalReadService) {}

  @Get()
  async list(@Req() request: Request) {
    await this.auth.require(request);
    return {...await this.drafts.list(),readAvailable:await this.reader.available()};
  }

  @Post('read')
  async read(@Body() body:unknown,@Headers('idempotency-key') key:string|undefined,@Req() request:Request,@Res({passthrough:true}) response:Response) {
    const actor=await this.auth.require(request,true),controller=new AbortController();
    const closed=()=>{if(!response.writableEnded)controller.abort();};response.once('close',closed);
    try{return await this.reader.read(body,actor,key,controller.signal);}finally{response.off('close',closed);}
  }

  @Get('reads/:key')
  async readReceipt(@Param('key') key:string,@Req() request:Request){return this.reader.receipt(key,await this.auth.require(request));}

  @Get(':id')
  async detail(@Param('id') id:string,@Req() request:Request){await this.auth.require(request);return this.drafts.detail(id);}

  @Patch(':id')
  async complete(@Param('id') id: string, @Body() body: unknown, @Req() request: Request,@Headers('idempotency-key') key:string|undefined) {
    return this.drafts.complete(id,body,await this.auth.require(request,true),key);
  }

  @Post(':id/accept')
  async accept(@Param('id') id:string,@Body() body:unknown,@Headers('idempotency-key') key:string|undefined,@Req() request:Request){return this.drafts.accept(id,body,await this.auth.require(request,true),key);}
}
