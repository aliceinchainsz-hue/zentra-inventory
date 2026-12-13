import {Controller,Get,Inject,Param,Req} from '@nestjs/common';
import type {Request} from 'express';
import {AuthService} from './auth.js';
import {ChannelComparisonsService} from './channel-comparisons.js';

@Controller('api/variants')
export class ChannelComparisonsController{
 constructor(@Inject(AuthService)private readonly auth:AuthService,@Inject(ChannelComparisonsService)private readonly comparisons:ChannelComparisonsService){}
 @Get(':id/channel-comparison')async get(@Param('id')id:string,@Req()request:Request){return this.comparisons.get(id,await this.auth.require(request));}
}
