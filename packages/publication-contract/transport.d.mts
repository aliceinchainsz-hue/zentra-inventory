import type { Buffer } from 'node:buffer';
import type { MediaAck, MediaDescriptor, PublicManifest, ReplicaAck, ReplicaScope, ReplicaStatus, Signer } from './contract.mjs';
export interface ReplicaTransport {
  uploadMedia(descriptor: MediaDescriptor, bytes: Buffer): Promise<MediaAck>;
  publish(manifest: PublicManifest): Promise<ReplicaAck>;
  status(): Promise<ReplicaStatus>;
  send(manifest: PublicManifest, readMedia: (descriptor: MediaDescriptor) => Buffer | Promise<Buffer>): Promise<ReplicaAck>;
}
export type BeforeReplicaRequest = (request: Readonly<{ method: 'GET' | 'PUT' | 'POST'; path: string }>) => void | Promise<void>;
export function createReplicaTransport(options: { endpoint: string; scope: ReplicaScope; signer: Signer; fetchImpl?: typeof globalThis.fetch; clock?: () => number; allowLoopbackTest?: boolean; beforeRequest?: BeforeReplicaRequest }): ReplicaTransport;
