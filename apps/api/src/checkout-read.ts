import { BadRequestException, Controller, Get, Header, Inject, NotFoundException, Param, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';

// No configuration, service or database import: the HTTP boundary can be
// exercised with an injected read-only synthetic port without normal startup.
export const CHECKOUT_CAPABILITY_HEADER = 'X-Zentra-Checkout-Token';
export const CHECKOUT_ALLOWED_HEADERS = Object.freeze(['Content-Type', 'X-CSRF-Token', 'Idempotency-Key', CHECKOUT_CAPABILITY_HEADER]);
export const CHECKOUT_READ_PORT = Symbol('ZENTRA_CHECKOUT_READ_PORT');
export interface CheckoutReadPort { get(id: string, token: string): Promise<unknown> }
type CapabilityRequest = Pick<Request, 'rawHeaders' | 'headers' | 'query' | 'url' | 'originalUrl'>;
const notFound = () => new NotFoundException('Ödeme kaydı bulunamadı.');

export function checkoutReadCapability(request: CapabilityRequest): string {
  // This route has no query parameters. Legacy token URLs never grant read
  // access, including when a valid header is also supplied; there is no fallback.
  if ([request.url, request.originalUrl].some(value => typeof value !== 'string' || value.includes('?'))
    || !request.query || typeof request.query !== 'object' || Array.isArray(request.query) || Object.keys(request.query).length !== 0
    || !Array.isArray(request.rawHeaders) || request.rawHeaders.length % 2 !== 0) throw notFound();
  let count = 0, raw: unknown;
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    const name: unknown = request.rawHeaders[index];
    if (typeof name !== 'string') throw notFound();
    if (name.toLowerCase() === CHECKOUT_CAPABILITY_HEADER.toLowerCase()) { count++; raw = request.rawHeaders[index + 1]; }
  }
  const token: unknown = request.headers[CHECKOUT_CAPABILITY_HEADER.toLowerCase()];
  // rawHeaders preserves physical duplicates that a normalized header map can
  // hide. Do not trim, join, lowercase or otherwise normalize opaque tokens.
  if (count !== 1 || typeof token !== 'string' || token !== raw || !/^[0-9a-f]{64}$/i.test(token)) throw notFound();
  return token;
}

@Controller('api/store/checkout')
export class CheckoutReadController {
  constructor(@Inject(CHECKOUT_READ_PORT) private readonly reader: CheckoutReadPort) {}

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  get(@Param('id') rawId: string, @Req() request: Request) {
    const token = checkoutReadCapability(request);
    const parsed = z.string().uuid().safeParse(rawId);
    if (!parsed.success) throw new BadRequestException('Kayıt kimliği geçersiz.');
    return this.reader.get(parsed.data.toLowerCase(), token);
  }
}
