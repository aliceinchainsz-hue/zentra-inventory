import type { Actor } from './auth.js';
import type { IntegrationIdentity } from './company-integration.js';
import type { TrendyolClient } from './channels/index.js';

export const CHANNEL_RUNTIME_PORT = 'TRENDYOL_CHANNEL_RUNTIME_PORT';
export interface ChannelRuntimeState {
  environment: 'stage' | 'production'; sellerId: string; credentialsConfigured: boolean;
  authorized: boolean; readsEnabled: boolean; writesEnabled: boolean; ordersEnabled: boolean;
  paused: boolean; productionConfirmed: boolean; version: number; reason: string | null;
  managedWritesEnabled?:boolean;managedOrdersEnabled?:boolean;
}
/** Composition supplies this capability. No worker discovers credentials or grants itself access. */
export interface ChannelRuntimePort {
  readonly identity: Readonly<IntegrationIdentity>;
  status(): Promise<ChannelRuntimeState>;
  withClient<T>(purpose: 'read' | 'write' | 'orders', use: (client: TrendyolClient, state: ChannelRuntimeState) => Promise<T>): Promise<T>;
  withManagedClient?<T>(purpose:'read'|'write'|'orders',scope:NonNullable<import('./channels/types.js').TrendyolSettings['writeScope']>,use:(client:TrendyolClient,state:ChannelRuntimeState)=>Promise<T>):Promise<T>;
  authorize(raw: unknown, actor: Actor, key: string | undefined): Promise<unknown>;
  pause(paused: boolean, actor: Actor, key: string | undefined): Promise<unknown>;
}
