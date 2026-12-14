import { Body, Controller, Get, Inject, Param, Patch, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { AuthService } from './auth.js';
import { InventoryOperationsService } from './inventory-operations.js';
import {decodeInventoryWorkbook,encodeInventoryWorkbook} from './inventory-xlsx.js';
import {z} from 'zod';
@Controller('api/inventory/operations')
export class InventoryOperationsController {
 constructor(@Inject(AuthService)private readonly auth:AuthService,@Inject(InventoryOperationsService)private readonly operations:InventoryOperationsService){}
 @Get('lookup')async lookup(@Query()query:unknown,@Req()request:Request){return this.operations.lookup(query,await this.auth.require(request));}
 @Get('reorder')async reorder(@Query()query:unknown,@Req()request:Request){return this.operations.reorder(query,await this.auth.require(request));}
 @Get('valuation')async valuation(@Req()request:Request){return this.operations.valuation(await this.auth.require(request));}
 @Get('critical')async critical(@Req()request:Request){return this.operations.critical(await this.auth.require(request));}
 @Patch('variants/:id/details')async details(@Param('id')id:string,@Body()body:unknown,@Req()request:Request){return this.operations.updateDetails(id,body,await this.auth.require(request),request.get('Idempotency-Key'));}
 @Post('stock')async stock(@Body()body:unknown,@Req()request:Request){return this.operations.stock(body,await this.auth.require(request),request.get('Idempotency-Key'));}
 @Post('manual-sales')async manualSale(@Body()body:unknown,@Req()request:Request){return this.operations.manualSale(body,await this.auth.require(request),request.get('Idempotency-Key'));}
 @Post('returns')async inspect(@Body()body:unknown,@Req()request:Request){return this.operations.inspectReturn(body,await this.auth.require(request),request.get('Idempotency-Key'));}
 @Post('returns/:id/release')async release(@Param('id')id:string,@Body()body:unknown,@Req()request:Request){return this.operations.releaseReturn(id,body,await this.auth.require(request),request.get('Idempotency-Key'));}
 @Get('orders/:id/picking')async picking(@Param('id')id:string,@Req()request:Request){return this.operations.orderPicking(id,await this.auth.require(request));}
 @Post('orders/:id/scan')async scan(@Param('id')id:string,@Body()body:unknown,@Req()request:Request){return this.operations.scan(id,body,await this.auth.require(request),request.get('Idempotency-Key'));}
 @Get('attempts/:operation/:target/:key')async attempt(@Param('operation')operation:string,@Param('target')target:string,@Param('key')key:string,@Req()request:Request){return this.operations.attempt(operation,target,key,await this.auth.require(request));}
 @Post('import/preview')async preview(@Body()body:unknown,@Req()request:Request){return this.operations.previewImport(body,await this.auth.require(request));}
 @Post('import/xlsx/preview')async xlsxPreview(@Body()body:unknown,@Req()request:Request){const actor=await this.auth.require(request),input=z.object({base64:z.string().min(4).max(6_000_000)}).strict().parse(body),{csv}=decodeInventoryWorkbook(input.base64);return {...await this.operations.previewImport({csv},actor),csv,sourceFormat:'xlsx'};}
 @Post('import/xlsx/commit')async xlsxCommit(@Body()body:unknown,@Req()request:Request){const actor=await this.auth.require(request),input=z.object({base64:z.string().min(4).max(6_000_000),reviewToken:z.string()}).strict().parse(body),{csv}=decodeInventoryWorkbook(input.base64);return this.operations.import({csv,reviewToken:input.reviewToken},actor,request.get('Idempotency-Key'));}
 @Get('import/template/xlsx')async xlsxTemplate(@Req()request:Request){await this.auth.require(request);const value=this.operations.template();return {format:'xlsx',exampleOnly:true,filename:value.filename.replace(/\.csv$/i,'.xlsx'),base64:encodeInventoryWorkbook(value.csv)};}
 @Post('export/xlsx')async xlsxExport(@Body()body:unknown,@Req()request:Request){const value=await this.operations.exportCsv(body,await this.auth.require(request));return {format:'xlsx',filename:value.filename.replace(/\.csv$/i,'.xlsx'),base64:encodeInventoryWorkbook(value.csv)};}
 @Post('import/errors/xlsx')async xlsxErrors(@Body()body:unknown,@Req()request:Request){await this.auth.require(request);const value=this.operations.exportErrors(body);return {format:'xlsx',filename:value.filename.replace(/\.csv$/i,'.xlsx'),base64:encodeInventoryWorkbook(value.csv)};}
 @Post('import/commit')async commit(@Body()body:unknown,@Req()request:Request){return this.operations.import(body,await this.auth.require(request),request.get('Idempotency-Key'));}
 @Get('import/template')async template(@Req()request:Request){await this.auth.require(request);return this.operations.template();}
 @Post('export')async export(@Body()body:unknown,@Req()request:Request){return this.operations.exportCsv(body,await this.auth.require(request));}
 @Post('import/errors')async errors(@Body()body:unknown,@Req()request:Request){await this.auth.require(request);return this.operations.exportErrors(body);}
}
