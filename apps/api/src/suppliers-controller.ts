import { Body, Controller, Get, Inject, Param, Patch, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { AuthService } from './auth.js';
import { SuppliersService } from './suppliers.js';

@Controller('api/inventory/suppliers')
export class SuppliersController {
  constructor(@Inject(AuthService) private readonly auth: AuthService, @Inject(SuppliersService) private readonly suppliers: SuppliersService) {}
  @Get() async list(@Query() query: unknown, @Req() request: Request) { return this.suppliers.list(query, await this.auth.require(request)); }
  @Post() async create(@Body() body: unknown, @Req() request: Request) { return this.suppliers.create(body, await this.auth.require(request)); }
  @Patch(':id') async update(@Param('id') id: string, @Body() body: unknown, @Req() request: Request) { return this.suppliers.update(id, body, await this.auth.require(request)); }
  @Post(':id/delete') async remove(@Param('id') id: string, @Body() body: unknown, @Req() request: Request) { return this.suppliers.remove(id, body, await this.auth.require(request)); }
}
